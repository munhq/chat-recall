/**
 * Postgres schema for the StorageDriver — mirrors the SQLite tables but adds a
 * `tenant` column to every table so one Postgres instance serves many teams
 * (the cloud/self-host multi-tenant model). Local/solo Postgres just uses the
 * default tenant. Idempotent: safe to run on every connection.
 *
 * FTS: SQLite's FTS5 virtual table becomes a real `memory_chunks` table with a
 * generated `tsv tsvector` column + GIN index (Postgres full-text search).
 * Vectors (pgvector) are added by PgVectorStore separately.
 */
import { embeddableChunkTypeSql } from './embed-policy.js';
import { STORE_TABLE_CLASSES, tableCommentsSql } from './table-classes.js';

export const PG_SCHEMA = /* sql */ `
-- This whole string is ONE implicit transaction, so SET LOCAL covers every
-- statement below it and cannot be separated from them.
--
-- The connection setting alone does not survive the trip. The server pool runs
-- pgbouncer in transaction mode, so a SET issued on its own lands on one server
-- connection and the DDL that follows can be handed a different one. The
-- chat_recall database carries statement_timeout=30s, which then applied to the
-- bootstrap and cancelled it mid-DDL:
--
--   error: canceling statement due to statement timeout   (SQLSTATE 57014)
--     at async applySchemaWithRetry (core/store/pg-pool.js)
--
-- That crashed the pod, and it recovered only because the next boot found most
-- of the work already done.
SET LOCAL statement_timeout = 0;
SET LOCAL lock_timeout = '30s';
CREATE TABLE IF NOT EXISTS memory_metadata (
  tenant          TEXT NOT NULL DEFAULT 'default',
  id              TEXT NOT NULL,
  source_type     TEXT NOT NULL,
  title           TEXT NOT NULL,
  project_path    TEXT NOT NULL DEFAULT '',
  project_id      TEXT NOT NULL DEFAULT '',
  content_preview TEXT NOT NULL DEFAULT '',
  file_path       TEXT NOT NULL DEFAULT '',
  mtime           BIGINT NOT NULL DEFAULT 0,
  indexed_at      BIGINT NOT NULL,
  extra_json      TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (tenant, id, source_type)
);
CREATE INDEX IF NOT EXISTS idx_mm_tenant_project ON memory_metadata(tenant, project_path);
CREATE INDEX IF NOT EXISTS idx_mm_tenant_mtime ON memory_metadata(tenant, mtime);
-- The lookup of a session by its whole id. This index holds the sessions only, so
-- it is smaller than the primary key: GET
-- /api/conversations/:id/markers read 104 blocks without it and 100 with it. The search for the first part of an
-- id (expandSessionId() in routes/conversations.ts) uses idx_mm_session_id_c,
-- which buildConcurrentIndexes in pg-pool.ts builds.
CREATE INDEX IF NOT EXISTS idx_mm_session_id_prefix
  ON memory_metadata (tenant, id text_pattern_ops)
  WHERE source_type = 'session';

CREATE TABLE IF NOT EXISTS memory_links (
  id           BIGSERIAL PRIMARY KEY,
  tenant       TEXT NOT NULL DEFAULT 'default',
  source_type  TEXT NOT NULL,
  source_id    TEXT NOT NULL,
  target_type  TEXT NOT NULL,
  target_id    TEXT NOT NULL,
  link_type    TEXT NOT NULL,
  confidence   REAL NOT NULL DEFAULT 1.0,
  created_at   BIGINT NOT NULL,
  UNIQUE (tenant, source_type, source_id, target_type, target_id, link_type)
);
CREATE INDEX IF NOT EXISTS idx_links_src ON memory_links(tenant, source_type, source_id);
CREATE INDEX IF NOT EXISTS idx_links_tgt ON memory_links(tenant, target_type, target_id);

CREATE TABLE IF NOT EXISTS content_cache (
  tenant       TEXT NOT NULL DEFAULT 'default',
  id           TEXT NOT NULL,
  source_type  TEXT NOT NULL,
  content_json TEXT NOT NULL DEFAULT '',
  mtime        BIGINT NOT NULL,
  PRIMARY KEY (tenant, id, source_type)
);
-- #11: the envelope body moves to object storage (see object-store.ts and
-- PgStore's content-cache accessors). The row keeps the key, the digest and the
-- uncompressed size; content_json stays for deployments with no bucket and
-- for rows written before one existed, so both shapes read. ADD COLUMN with a
-- constant default is metadata-only on Postgres 11+, so this takes no long lock
-- and rewrites nothing.
ALTER TABLE content_cache ADD COLUMN IF NOT EXISTS object_key    TEXT   NOT NULL DEFAULT '';
ALTER TABLE content_cache ADD COLUMN IF NOT EXISTS content_hash  TEXT   NOT NULL DEFAULT '';
ALTER TABLE content_cache ADD COLUMN IF NOT EXISTS content_bytes BIGINT NOT NULL DEFAULT 0;
-- #29: the number of messages the row holds (a base or a tail segment), so a page
-- read picks the rows that cover its window from the counts and reads only those
-- bodies. -1 means not counted: the row was written before the column existed.
ALTER TABLE content_cache ADD COLUMN IF NOT EXISTS msg_count INTEGER NOT NULL DEFAULT -1;
-- #117: an index answers alone only for the pages that a vacuum marked as visible to
-- all. With the default of 20% of the rows, content_cache had 711 such pages of 1,272 on
-- 2026-12-31, and the list of the sessions read the other pages from the table. A vacuum
-- now runs after about 2% of the rows changed.
ALTER TABLE memory_metadata SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_insert_scale_factor = 0.02);
ALTER TABLE content_cache SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_insert_scale_factor = 0.02);

CREATE TABLE IF NOT EXISTS kv_store (
  tenant      TEXT NOT NULL DEFAULT 'default',
  scope       TEXT NOT NULL,
  key         TEXT NOT NULL,
  value       TEXT NOT NULL,
  updated_at  BIGINT NOT NULL,
  PRIMARY KEY (tenant, scope, key)
);

-- Cross-tool sync intents (Model B queue). UI enqueues "copy X from Y to Z"
-- (or sync_all); the local CLI agent drains pending rows, copies on the
-- user's machine, and acks status. Tenant + device scoped (RLS-walled).
CREATE TABLE IF NOT EXISTS sync_intents (
  tenant        TEXT NOT NULL DEFAULT 'default',
  id            TEXT NOT NULL,
  device_id     TEXT,
  kind          TEXT NOT NULL,
  artifact_type TEXT,
  name          TEXT,
  from_tool     TEXT,
  to_tool       TEXT,
  status        TEXT NOT NULL DEFAULT 'pending',
  result        TEXT,
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL,
  created_by    TEXT,
  PRIMARY KEY (tenant, id)
);
CREATE INDEX IF NOT EXISTS idx_sync_intents_pending ON sync_intents (tenant, status, created_at);
-- The self-heal sweep looks up the last recheck of each session through
-- idx_sync_intents_recheck, which buildConcurrentIndexes makes (pg-pool.ts).

-- ── Per-device idempotency ledgers ──────────────────────────────────────────
-- Both were better-sqlite3 files under ~/.chat-recall (team-installs.db,
-- vault-uploads.db). They were the ONLY reason the shipped CLI needed a native
-- module at boot, and they contradicted the product model: the server is the
-- only datastore. Device-scoped, not tenant-wide — "which artifacts did THIS
-- machine write" and "which sessions did THIS machine upload" are facts about
-- one device, and a second machine must not skip work a first one did.
--
-- NEITHER TABLE STORES A LOCAL FILESYSTEM PATH, deliberately. The SQLite
-- versions did (team_installs.path, vault_uploads.source_path), and lifting
-- those verbatim would have started shipping absolute paths off the machine for
-- the first time. Both are avoidable: the install path is recomputed locally by
-- installPathFor(type, name, tool) — which is why type/name are stored, and both
-- are already server-side in team_artifacts — and vault_uploads.source_path was
-- written but never read. Do not add a path column back.
CREATE TABLE IF NOT EXISTS team_installs (
  tenant        TEXT NOT NULL DEFAULT 'default',
  device_id     TEXT NOT NULL,
  artifact_id   TEXT NOT NULL,
  tool          TEXT NOT NULL,
  artifact_type TEXT NOT NULL,
  artifact_name TEXT NOT NULL,
  sha256        TEXT NOT NULL,
  installed_at  BIGINT NOT NULL,
  PRIMARY KEY (tenant, device_id, artifact_id, tool)
);
CREATE INDEX IF NOT EXISTS idx_team_installs_artifact ON team_installs(tenant, device_id, artifact_id);

-- source_sha256 is the whole point: unchanged source => no re-encrypt, no
-- re-upload. It is a hash of content the vault already holds, not new egress.
CREATE TABLE IF NOT EXISTS vault_uploads (
  tenant        TEXT NOT NULL DEFAULT 'default',
  device_id     TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  tool          TEXT NOT NULL,
  source_sha256 TEXT NOT NULL,
  cipher_sha256 TEXT NOT NULL,
  uploaded_at   BIGINT NOT NULL,
  PRIMARY KEY (tenant, device_id, session_id, tool)
);

CREATE TABLE IF NOT EXISTS memory_chunks (
  tenant       TEXT NOT NULL DEFAULT 'default',
  chunk_id     TEXT NOT NULL,
  item_id      TEXT NOT NULL,
  source_type  TEXT NOT NULL,
  title        TEXT NOT NULL DEFAULT '',
  text         TEXT NOT NULL DEFAULT '',
  chunk_type   TEXT NOT NULL DEFAULT '',
  project_path TEXT NOT NULL DEFAULT '',
  project_id   TEXT NOT NULL DEFAULT '',
  file_path    TEXT NOT NULL DEFAULT '',
  mtime        BIGINT NOT NULL DEFAULT 0,
  tsv          tsvector GENERATED ALWAYS AS (
                 to_tsvector('english', coalesce(title,'') || ' ' || coalesce(text,''))
               ) STORED,
  PRIMARY KEY (tenant, chunk_id)
);
-- #10: write-through flag — true once the embed worker has a row in
-- memory_vectors for this chunk. The pending-vectors count and the embed
-- worker's claim both read it instead of a NOT EXISTS anti-join against
-- memory_vectors, which probed the vector index once per chunk (661 ms on
-- 314,805 chunks). The embedder sets it when it inserts a vector and clears it
-- when it drops one (see vector.ts). ADD COLUMN with a constant default is a
-- metadata-only change in Postgres 11+, so it rewrites nothing and takes no
-- long lock on the live table.
ALTER TABLE memory_chunks ADD COLUMN IF NOT EXISTS has_vector BOOLEAN NOT NULL DEFAULT false;
-- #10 follow-up: true when this chunk's parent session is "trivial" (few turns
-- and little output — see embed-policy.ts), so the chunk will never be embedded.
-- Maintained by the writer (pg.ts): set at chunk insert from the parent
-- memory_metadata, cleared when a session grows past the threshold. It is in the
-- idx_chunks_pending_vector_v2 predicate, so trivial chunks stay out of the
-- pending scan entirely. Constant default ⇒ metadata-only ADD COLUMN.
ALTER TABLE memory_chunks ADD COLUMN IF NOT EXISTS trivial BOOLEAN NOT NULL DEFAULT false;
-- The word list of a chunk stays in the row (MAIN), and a long text goes out of line in its place. ts_rank reads the list
-- of each match: on 2027-01-01 the lists were out of line, and 3,219 searches of production read 5.9 million blocks of
-- them from the disk. The short columns stay in the row too: see "A row over 2 kB" below. The worker writes the older rows
-- again (moveChunkRows), and chunk_row_moves holds its place.
DROP TABLE IF EXISTS word_list_moves;
CREATE TABLE IF NOT EXISTS chunk_row_moves (
  tenant      TEXT PRIMARY KEY,
  after_chunk TEXT NOT NULL,
  done        BOOLEAN NOT NULL
);
-- The search index keeps the entry of an old row version until a vacuum, and a search reads the table for each entry. With
-- the default of 20% of the rows, a search of 2027-01-02 took 15,502 entries for 11,534 rows (#95). A vacuum now runs
-- after about 5% of the rows changed.
ALTER TABLE memory_chunks SET (autovacuum_vacuum_scale_factor = 0.05);
-- btree_gin lets the tenant column join the tsvector in one GIN index, which
-- puts it in the index condition. The index is built by buildConcurrentIndexes
-- in pg-pool.ts, because CREATE INDEX CONCURRENTLY cannot run inside the
-- implicit transaction this string becomes. btree_gin is a trusted extension,
-- so a non-superuser database owner can create it. Where the role cannot,
-- buildConcurrentIndexes logs the failure and leaves the table with the
-- indexes it already has, and search runs on Postgres FTS either way.
DO $$ BEGIN
  CREATE EXTENSION IF NOT EXISTS btree_gin;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'btree_gin unavailable (%) — search uses the tsv-only index', SQLERRM;
END $$;
-- The searchable index is idx_chunks_tenant_tsv_time, built by
-- buildConcurrentIndexes in pg-pool.ts. It is NOT declared here.
--
-- It was, alongside its replacement, and the two fought: this string recreated
-- idx_chunks_tsv on every boot, buildConcurrentIndexes dropped it again once
-- the replacement reported indisvalid, and the next pod rebuilt it. Each
-- rebuild is a full GIN build over memory_chunks that blocks the boot, so pods
-- stopped answering their probes and Kubernetes restarted them:
-- three sessions sat in this one statement for 37 seconds at once.
CREATE INDEX IF NOT EXISTS idx_chunks_item ON memory_chunks(tenant, source_type, item_id);
-- Importance feed (recall_wake_up / topImportantChunks): filter + order by the
-- imp digit parsed out of chunk_type. Expression index so the scan is an index
-- range, not a full table scan, on every wake-up. The expression is IMMUTABLE
-- (substring/nullif/coalesce/cast), so it's index-eligible.
CREATE INDEX IF NOT EXISTS idx_chunks_importance ON memory_chunks
  (tenant, (COALESCE(NULLIF(substring(chunk_type FROM 'imp([0-9])'), '')::int, 0)) DESC, mtime DESC);
-- Typo tolerance: pg_trgm + a trigram GIN index on chunk text powers the
-- word-similarity fallback in searchFTS (a misspelled query still finds the
-- right sessions). Best-effort: pg_trgm is a "trusted" extension (a non-super
-- DB owner can create it), but if the role can't, swallow it — searchFTS's
-- trigram fallback is itself try/wrapped, so search degrades to plain FTS.
-- The trigram index is idx_chunks_tenant_trgm, built by buildConcurrentIndexes
-- for the same reason, and it is not declared here either.
DO $$ BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'pg_trgm unavailable (%) — search falls back to plain FTS', SQLERRM;
END $$;

CREATE TABLE IF NOT EXISTS secret_findings (
  id          BIGSERIAL PRIMARY KEY,
  tenant      TEXT NOT NULL DEFAULT 'default',
  session_id  TEXT NOT NULL,
  detector    TEXT NOT NULL,
  rule        TEXT NOT NULL,
  line        INTEGER,
  preview     TEXT,
  scanned_at  BIGINT NOT NULL,
  verified    INTEGER,
  UNIQUE (tenant, session_id, detector, rule, line)
);
CREATE INDEX IF NOT EXISTS idx_sf_tenant_session ON secret_findings(tenant, session_id);

CREATE TABLE IF NOT EXISTS secret_rules (
  id          BIGSERIAL PRIMARY KEY,
  tenant      TEXT NOT NULL DEFAULT 'default',
  name        TEXT NOT NULL,
  regex       TEXT NOT NULL,
  severity    TEXT NOT NULL CHECK (severity IN ('critical','high','medium','low')),
  description TEXT,
  enabled     INTEGER NOT NULL DEFAULT 1,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL,
  UNIQUE (tenant, name)
);
-- redact: promotes a tenant rule from report-only to REDACTING. The collector
-- installs those rules into its in-process redactor, so a rule added in the
-- dashboard starts masking on every device without a CLI release. Add-only --
-- see installServerRulePack() in secret-redactor.ts.
ALTER TABLE secret_rules ADD COLUMN IF NOT EXISTS redact INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS secret_dismissals (
  tenant       TEXT NOT NULL DEFAULT 'default',
  preview      TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('rotated','false_positive','dismissed')),
  reason       TEXT,
  dismissed_at BIGINT NOT NULL,
  PRIMARY KEY (tenant, preview)
);

-- Once-only ledger for verified-live secret alerts. The sync route
-- DELETE/re-INSERTs findings on every sync, so it can't tell "new" from
-- "re-seen"; an INSERT ... ON CONFLICT DO NOTHING here gives genuine
-- fire-once-per-(tenant,preview) semantics for the alert path.
CREATE TABLE IF NOT EXISTS alerted_secrets (
  tenant     TEXT NOT NULL DEFAULT 'default',
  preview    TEXT NOT NULL,
  alerted_at BIGINT NOT NULL,
  PRIMARY KEY (tenant, preview)
);

CREATE TABLE IF NOT EXISTS session_metadata (
  tenant         TEXT NOT NULL DEFAULT 'default',
  session_id     TEXT NOT NULL,
  first_prompt   TEXT NOT NULL DEFAULT '',
  summary        TEXT NOT NULL DEFAULT '',
  summary_source TEXT NOT NULL DEFAULT 'original',
  mtime          BIGINT NOT NULL DEFAULT 0,
  indexed_at     BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant, session_id)
);
-- User-assigned conversation name (mirrors Claude Code's /rename). Written
-- ONLY by setUserTitle; the sync/summary upsert (caches.ts PgMetadataCache.set)
-- deliberately omits this column so a name survives every re-sync.
ALTER TABLE session_metadata ADD COLUMN IF NOT EXISTS user_title TEXT;

-- Native title assigned by the originating tool (Claude ai-title, OpenCode
-- session.title, …), synced from the collector. Written only by setToolTitle.
ALTER TABLE session_metadata ADD COLUMN IF NOT EXISTS tool_title TEXT;
-- Work-queue index for the summary backfill (summary-worker SKIP-LOCKED claim).
-- The claim scans only un-summarised rows; this keeps it O(pending) instead of
-- O(all sessions) as the table grows. summary is NOT NULL DEFAULT empty-string,
-- so the empty-string predicate covers the whole pending backlog.
CREATE INDEX IF NOT EXISTS idx_session_metadata_pending
  ON session_metadata (tenant, mtime) WHERE summary = '';

CREATE TABLE IF NOT EXISTS tenants (
  tenant      TEXT PRIMARY KEY,
  created_at  BIGINT NOT NULL
);
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS display_name TEXT;
-- ── Signup attribution ────────────────────────────────────────────────────
-- First touch, captured on the marketing site before this tenant existed, and
-- written once when the tenant row is created. NEVER updated afterwards: the
-- referrer that earned the signup is the one that counts, and a later direct
-- visit must not overwrite it.
--
-- signup_source is a NORMALISED bucket from a closed set (see
-- attribution.ts) — raw referrer strings are unusable for GROUP BY. The raw
-- host is kept alongside it so a mis-bucketed row is debuggable instead of lost.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS signup_source   TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS signup_referrer TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS signup_campaign TEXT;
-- The anonymous id the page minted on first touch, also handed to the analytics
-- session. This column is the join: analytics knows a visitor came from
-- reddit.com, this knows a tenant was created, and the id is what makes those the
-- same person rather than two unrelated counts.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS signup_anon_id TEXT;
-- ISO-3166-1 alpha-2, from the edge's own resolution on the signup request.
-- Cloudflare has set CF-IPCountry on every forwarded request since the domain
-- moved behind it; nothing read the header, so a tenant's country was
-- unknowable after the fact even though it arrived with the signup.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS signup_country TEXT;
CREATE INDEX IF NOT EXISTS idx_tenants_signup_anon ON tenants (signup_anon_id) WHERE signup_anon_id IS NOT NULL;

-- ── Control plane: identity → tenant mapping ────────────────────────────
-- Deliberately NOT in the RLS loop below: these rows are looked up BEFORE a
-- tenant is established (token → tenant, user → memberships). The server
-- queries them by verified token hash / Keycloak sub only.
CREATE TABLE IF NOT EXISTS agent_tokens (
  id          BIGSERIAL PRIMARY KEY,
  tenant      TEXT NOT NULL,
  device_id   TEXT NOT NULL,
  token_hash  TEXT NOT NULL,          -- sha256(raw token); raw shown once
  user_sub    TEXT,
  created_at  BIGINT NOT NULL,
  revoked_at  BIGINT,
  UNIQUE (tenant, device_id)
);
CREATE INDEX IF NOT EXISTS idx_agent_tokens_hash ON agent_tokens(token_hash);
-- Device liveness: stamped (throttled) by the auth layer on every device-token
-- request. Without these a machine that stops syncing — or runs a CLI too old
-- to self-update — is invisible: nothing on the server knows it exists, so no
-- UI can warn about it. Additive + nullable; NULL = "has not checked in since
-- this shipped", which the UI renders as unknown rather than as a problem.
ALTER TABLE agent_tokens ADD COLUMN IF NOT EXISTS last_seen_at BIGINT;
ALTER TABLE agent_tokens ADD COLUMN IF NOT EXISTS cli_version  TEXT;
ALTER TABLE agent_tokens ADD COLUMN IF NOT EXISTS os           TEXT;

CREATE TABLE IF NOT EXISTS teams (
  slug        TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  owner_sub   TEXT NOT NULL,
  created_at  BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS memberships (
  user_sub    TEXT NOT NULL,
  team_slug   TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','member')),
  email       TEXT,
  created_at  BIGINT NOT NULL,
  PRIMARY KEY (user_sub, team_slug)
);
CREATE INDEX IF NOT EXISTS idx_memberships_team ON memberships(team_slug);
CREATE TABLE IF NOT EXISTS invites (
  token_hash  TEXT PRIMARY KEY,       -- sha256(raw invite)
  team_slug   TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','member')),
  email_hint  TEXT,
  created_by  TEXT NOT NULL,
  expires_at  BIGINT NOT NULL,
  used_at     BIGINT
);

-- Team toolkit library: one row per artifact (latest version only; publishing
-- the same (type,tool,name) bumps version in place). Bodies are small
-- (skills/commands/CLAUDE.md — capped at the API layer), base64-encoded.
-- Access is membership-checked at the route layer (control plane), not RLS.
CREATE TABLE IF NOT EXISTS team_artifacts (
  team_slug   TEXT NOT NULL,
  id          TEXT NOT NULL,          -- a_<sha256(team|type|tool|name)[:16]>
  type        TEXT NOT NULL,
  tool        TEXT NOT NULL,
  name        TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  author_sub  TEXT NOT NULL,
  sha256      TEXT NOT NULL,          -- of the raw (decoded) body
  pinned_to   TEXT,
  body_b64    TEXT NOT NULL,
  bytes       INTEGER NOT NULL,
  updated_at  BIGINT NOT NULL,
  revoked_at  BIGINT,
  PRIMARY KEY (team_slug, id)
);
CREATE INDEX IF NOT EXISTS idx_team_artifacts_updated ON team_artifacts(team_slug, updated_at);

-- Billing / entitlement: per-tenant subscription state, flipped by Stripe
-- webhooks. Control-plane (NOT RLS-walled): the billing gate reads it by
-- verified tenant id to decide access BEFORE running a tenant-scoped query,
-- and the webhook writes it with no tenant GUC in context (the tenant comes
-- from Stripe's client_reference_id / subscription metadata).
CREATE TABLE IF NOT EXISTS entitlements (
  tenant                 TEXT PRIMARY KEY,
  plan                   TEXT,
  status                 TEXT,
  current_period_end     BIGINT,
  stripe_customer_id     TEXT,
  stripe_subscription_id TEXT,
  -- Seats the subscription bills for. Checkout validated the count and then
  -- forgot it, so nothing could enforce it when a team grew; this is what the
  -- invite path reads. Null = never recorded (a trial, or a pre-column row).
  seats                  INTEGER,
  updated_at             BIGINT
);
-- Seats billed for. A live database predates the column, so it arrives here
-- rather than from the CREATE above, which does nothing to a table that already
-- exists. This ALTER must stay BELOW that CREATE: above it, a FRESH database has
-- no entitlements table yet and boot dies on 42P01 before it is ever made.
ALTER TABLE entitlements ADD COLUMN IF NOT EXISTS seats INTEGER;

-- Sync usage, per tenant per calendar month ('YYYY-MM'). The free tier meters
-- ingest by BYTES (a monthly quota plus a total cap), and a counter that can be
-- incremented atomically is the only shape that survives two API pods taking
-- batches for the same tenant at once — tenant_settings is read-modify-write and
-- would lose increments. Not RLS-walled for the same reason entitlements isn't:
-- the ingest path checks it before any tenant GUC is established.
CREATE TABLE IF NOT EXISTS sync_usage (
  tenant TEXT NOT NULL,
  month  TEXT NOT NULL,
  bytes  BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant, month)
);

-- SELF-HOST LICENCES. A serial is what the customer receives; it carries no grant
-- of its own, so issuing one needs no signing key online. The instance exchanges it
-- for a short-lived signed entitlement (routes/licence.ts), which is what makes a
-- self-host licence revocable and billable monthly — an offline key is neither.
--
-- Keyed on the serial. stripe_subscription_id is the authority on whether it is
-- still paid: activation checks the live subscription rather than trusting a status
-- column that a failed webhook could leave stale.
CREATE TABLE IF NOT EXISTS licences (
  serial                 TEXT PRIMARY KEY,
  email                  TEXT,
  holder                 TEXT,
  features               TEXT NOT NULL DEFAULT '',
  seats                  INTEGER,
  stripe_customer_id     TEXT,
  stripe_subscription_id TEXT,
  status                 TEXT NOT NULL DEFAULT 'active',
  created_at             BIGINT NOT NULL,
  updated_at             BIGINT NOT NULL,
  last_activated_at      BIGINT,
  activation_count       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_licences_subscription ON licences(stripe_subscription_id);
CREATE INDEX IF NOT EXISTS idx_licences_email ON licences(email);

-- Which instances have activated a licence. Counting them is the whole point of
-- going online: an offline key cannot tell you it is installed on forty servers.
CREATE TABLE IF NOT EXISTS licence_instances (
  serial        TEXT NOT NULL,
  instance_id   TEXT NOT NULL,
  first_seen_at BIGINT NOT NULL,
  last_seen_at  BIGINT NOT NULL,
  PRIMARY KEY (serial, instance_id)
);

-- Per-tenant product settings (key/value, controlled from the dashboard).
CREATE TABLE IF NOT EXISTS tenant_settings (
  tenant       TEXT NOT NULL,
  key          TEXT NOT NULL,
  value        TEXT NOT NULL,
  updated_at   BIGINT NOT NULL,
  PRIMARY KEY (tenant, key)
);
-- Not RLS-walled: read by the sync client before tenant context is established.

-- MetadataCache: per-session compute cache + summary-error tracking.
CREATE TABLE IF NOT EXISTS summary_errors (
  tenant          TEXT NOT NULL DEFAULT 'default',
  session_id      TEXT NOT NULL,
  error           TEXT NOT NULL,
  attempt_count   INTEGER NOT NULL DEFAULT 1,
  first_failed_at BIGINT NOT NULL,
  last_failed_at  BIGINT NOT NULL,
  PRIMARY KEY (tenant, session_id)
);
CREATE TABLE IF NOT EXISTS compute_cache (
  tenant        TEXT NOT NULL DEFAULT 'default',
  session_id    TEXT NOT NULL,
  kind          TEXT NOT NULL,
  mtime         BIGINT NOT NULL,
  payload_json  TEXT,
  payload_gz    BYTEA,
  computed_at   BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant, session_id, kind)
);

-- OutcomeCache
CREATE TABLE IF NOT EXISTS session_outcome_cache (
  tenant              TEXT NOT NULL DEFAULT 'default',
  session_id          TEXT NOT NULL,
  tool                TEXT NOT NULL,
  status              TEXT NOT NULL,
  reason              TEXT NOT NULL,
  file_mtime          BIGINT NOT NULL,
  file_size           BIGINT NOT NULL,
  content_hash        TEXT NOT NULL DEFAULT '',
  file_count          INTEGER NOT NULL DEFAULT 0,
  lines_added         INTEGER NOT NULL DEFAULT 0,
  lines_removed       INTEGER NOT NULL DEFAULT 0,
  commits             INTEGER NOT NULL DEFAULT 0,
  is_full             INTEGER NOT NULL DEFAULT 0,
  classified_at       BIGINT NOT NULL,
  last_scanned_offset BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant, session_id)
);
-- The interrupted sessions of a tenant (PgOutcomeCache.interruptedIds) come from the index alone.
CREATE INDEX IF NOT EXISTS idx_session_outcome_status ON session_outcome_cache(tenant, status, session_id);

-- KnowledgeGraph
CREATE TABLE IF NOT EXISTS kg_entities (
  tenant     TEXT NOT NULL DEFAULT 'default',
  id         TEXT NOT NULL,
  name       TEXT NOT NULL,
  type       TEXT NOT NULL DEFAULT 'unknown',
  properties TEXT NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant, id)
);
CREATE TABLE IF NOT EXISTS kg_triples (
  tenant         TEXT NOT NULL DEFAULT 'default',
  id             TEXT NOT NULL,
  subject        TEXT NOT NULL,
  predicate      TEXT NOT NULL,
  object         TEXT NOT NULL,
  valid_from     TEXT,
  valid_to       TEXT,
  confidence     REAL NOT NULL DEFAULT 1.0,
  source_session TEXT,
  source_file    TEXT,
  origin         TEXT NOT NULL DEFAULT 'extracted',
  extracted_at   TEXT NOT NULL DEFAULT to_char(now(),'YYYY-MM-DD"T"HH24:MI:SS'),
  PRIMARY KEY (tenant, id)
);
-- Backfill the origin column on pre-existing deployments (idempotent).
ALTER TABLE kg_triples ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'extracted';
CREATE INDEX IF NOT EXISTS idx_kgt_predicate ON kg_triples(tenant, predicate);
-- The key an ingest upserts on. Without it every imported triple needed a SELECT
-- of its own before its INSERT, which is four round trips per triple: a sync
-- carrying 5905 of them issued ~23600 statements in sequence while holding one
-- pooled connection.
--
-- PARTIAL, on live rows. A full index including valid_to breaks supersede:
-- addTriple and invalidate expire a row by setting valid_to, which MOVES that
-- row's key, and if an expired row already sits at the destination the UPDATE
-- raises a unique violation and fails the whole request. Reachable when a client
-- imports a historical expired fact and the same fact is later asserted live
-- with the same start date. A row leaves a partial index when it expires, so the
-- move is always free.
CREATE UNIQUE INDEX IF NOT EXISTS kg_triples_live_key
    ON kg_triples (tenant, subject, predicate, object, COALESCE(valid_from,''))
 WHERE valid_to IS NULL;
-- The import path matches EXPIRED rows too, so it cannot use the partial index.
-- Its index is idx_kgt_import_c in CONCURRENT_INDEXES (pg-pool.ts).

-- WAL audit + agent diary
CREATE TABLE IF NOT EXISTS session_tombstones (
  tenant     TEXT NOT NULL DEFAULT 'default',
  session_id TEXT NOT NULL,
  deleted_at BIGINT NOT NULL,
  PRIMARY KEY (tenant, session_id)
);

CREATE TABLE IF NOT EXISTS raw_sessions (
  tenant       TEXT NOT NULL DEFAULT 'default',
  session_id   TEXT NOT NULL,
  tool         TEXT NOT NULL,
  mtime        BIGINT NOT NULL,
  size         BIGINT NOT NULL,
  gz           BYTEA NOT NULL,
  captured_at  BIGINT NOT NULL,
  -- Session's project identity, captured on the client (where git resolves) so
  -- the shrink-protected archive is SELF-SUFFICIENT: server-side self-heal can
  -- fully rebuild a lost session — content AND grouping — from raw alone.
  project_id   TEXT NOT NULL DEFAULT '',
  project_path TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (tenant, session_id)
);
ALTER TABLE raw_sessions ADD COLUMN IF NOT EXISTS project_id   TEXT NOT NULL DEFAULT '';
ALTER TABLE raw_sessions ADD COLUMN IF NOT EXISTS project_path TEXT NOT NULL DEFAULT '';
-- The archive bytes moved to object storage. An empty object_key means the row
-- still carries its bytes in gz, which is what a deployment with no object
-- store configured keeps doing, and what every row written before the move
-- looks like. getRawSession reads whichever of the two the row has, so the
-- backfill can run a row at a time with nothing waiting on it.
--
-- Authorization does not move with the bytes. The key is reachable only
-- through this row, and this row is behind tenant_isolation and
-- author_visibility, so a caller who cannot select it never learns the key.
ALTER TABLE raw_sessions ADD COLUMN IF NOT EXISTS object_key   TEXT NOT NULL DEFAULT '';
ALTER TABLE raw_sessions ALTER COLUMN gz DROP NOT NULL;
-- What the last repair pass and the last secret scan found, so that a pass opens
-- only the sessions whose numbers differ (rawSessionsToCheck, sessionsToScan).
-- A new archive clears check_version. msg_count is what the archive parses to.
ALTER TABLE raw_sessions ADD COLUMN IF NOT EXISTS msg_count     INTEGER NOT NULL DEFAULT -1;
ALTER TABLE raw_sessions ADD COLUMN IF NOT EXISTS has_text      BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE raw_sessions ADD COLUMN IF NOT EXISTS check_version TEXT    NOT NULL DEFAULT '';
ALTER TABLE raw_sessions ADD COLUMN IF NOT EXISTS checked_at    BIGINT  NOT NULL DEFAULT 0;
ALTER TABLE raw_sessions ADD COLUMN IF NOT EXISTS scan_version  TEXT    NOT NULL DEFAULT '';
ALTER TABLE raw_sessions ADD COLUMN IF NOT EXISTS scan_mark     TEXT    NOT NULL DEFAULT '';
-- Finds the rows the backfill still has to move.
CREATE INDEX IF NOT EXISTS idx_raw_unmigrated ON raw_sessions (tenant) WHERE object_key = '';
-- #121: the count of the archives needs the tenant and the session id, which the primary
-- key holds. On 2027-01-01 a vacuum had marked 160 of the 744 pages as visible to all, so
-- the count read the table: 295 to 662 ms in four slow requests of GET /api/status/sync.
ALTER TABLE raw_sessions SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_insert_scale_factor = 0.02);

CREATE TABLE IF NOT EXISTS wal_log (
  tenant     TEXT NOT NULL DEFAULT 'default',
  id         BIGSERIAL PRIMARY KEY,
  ts         BIGINT NOT NULL,
  operation  TEXT NOT NULL,
  payload    JSONB NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS diary_entries (
  tenant       TEXT NOT NULL DEFAULT 'default',
  id           TEXT NOT NULL,
  agent        TEXT NOT NULL,
  topic        TEXT NOT NULL DEFAULT '',
  content      TEXT NOT NULL,
  ts           TEXT NOT NULL,
  session_id   TEXT,
  project_path TEXT,
  PRIMARY KEY (tenant, id)
);
CREATE INDEX IF NOT EXISTS idx_diary_agent ON diary_entries(tenant, agent);

-- ── Code intelligence (codeindex merge) ─────────────────────────────────
-- Produced by the local codeindex Zig engine + the TS collector (git churn,
-- AI-authorship, complexity, action-plan synthesis), synced via /api/sync.
-- Findings + hotspots are derived/regenerable (replaced wholesale per project
-- on each re-index); actions carry durable user state (queued/done/dismissed)
-- and are upserted by deterministic id.
CREATE TABLE IF NOT EXISTS code_projects (
  tenant          TEXT NOT NULL DEFAULT 'default',
  project_id      TEXT NOT NULL,
  root_path       TEXT NOT NULL DEFAULT '',
  file_count      INTEGER NOT NULL DEFAULT 0,
  symbol_count    INTEGER NOT NULL DEFAULT 0,
  langs_json      TEXT NOT NULL DEFAULT '{}',
  health_json     TEXT NOT NULL DEFAULT '{}',
  map_json        TEXT NOT NULL DEFAULT '{}',
  label           TEXT CHECK (label IN ('poc','production','engineering')),
  indexed_by      TEXT,
  last_indexed_at BIGINT NOT NULL DEFAULT 0,
  collector_version INTEGER,
  created_at      BIGINT NOT NULL,
  updated_at      BIGINT NOT NULL,
  PRIMARY KEY (tenant, project_id)
);
-- Additive for databases created before collector_version existed (idempotent;
-- lets the watch daemon re-derive projects indexed by an older collector).
ALTER TABLE code_projects ADD COLUMN IF NOT EXISTS collector_version INTEGER;
-- What the recommendations show of the project (StoredEvidence in core/code/recommendations.ts). Each write of an
-- index keeps it current. NULL is a project from before the column: the worker fills it (services/evidence-fill.ts).
ALTER TABLE code_projects ADD COLUMN IF NOT EXISTS evidence JSONB;

CREATE TABLE IF NOT EXISTS code_findings (
  tenant        TEXT NOT NULL DEFAULT 'default',
  id            TEXT NOT NULL,
  project_id    TEXT NOT NULL,
  category      TEXT NOT NULL,
  severity      TEXT NOT NULL,
  file          TEXT NOT NULL DEFAULT '',
  line          INTEGER,
  rule          TEXT NOT NULL DEFAULT '',
  title         TEXT NOT NULL DEFAULT '',
  snippet       TEXT NOT NULL DEFAULT '',
  why           TEXT NOT NULL DEFAULT '',
  agent_prompt  TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'open',
  first_seen_at BIGINT NOT NULL,
  last_seen_at  BIGINT NOT NULL,
  extra_json    TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (tenant, id)
);
CREATE INDEX IF NOT EXISTS idx_code_findings_proj ON code_findings(tenant, project_id, severity);
-- The newest findings of one kind of a project (listCodeFindings).
CREATE INDEX IF NOT EXISTS idx_code_findings_kind ON code_findings(tenant, project_id, category, severity, last_seen_at DESC);
-- The newest findings of one severity in all projects (services/auto-tasks.ts).
CREATE INDEX IF NOT EXISTS idx_code_findings_recent ON code_findings(tenant, severity, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS code_hotspots (
  tenant       TEXT NOT NULL DEFAULT 'default',
  id           TEXT NOT NULL,
  project_id   TEXT NOT NULL,
  file         TEXT NOT NULL DEFAULT '',
  churn        INTEGER NOT NULL DEFAULT 0,
  complexity   INTEGER NOT NULL DEFAULT 0,
  score        REAL NOT NULL DEFAULT 0,
  ai_authored  INTEGER NOT NULL DEFAULT 0,
  lines        INTEGER NOT NULL DEFAULT 0,
  suggestion   TEXT NOT NULL DEFAULT '',
  last_seen_at BIGINT NOT NULL,
  PRIMARY KEY (tenant, id)
);
CREATE INDEX IF NOT EXISTS idx_code_hotspots_proj ON code_hotspots(tenant, project_id, score);
-- Added after initial code_hotspots shape — ALTER so existing tables get it
-- (CREATE TABLE IF NOT EXISTS won't add columns to a pre-existing table).
ALTER TABLE code_hotspots ADD COLUMN IF NOT EXISTS suggestion TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS code_actions (
  tenant       TEXT NOT NULL DEFAULT 'default',
  id           TEXT NOT NULL,
  project_id   TEXT NOT NULL,
  pri          INTEGER NOT NULL DEFAULT 0,
  category     TEXT NOT NULL DEFAULT '',
  title        TEXT NOT NULL DEFAULT '',
  fix          TEXT NOT NULL DEFAULT '',
  loc_json     TEXT NOT NULL DEFAULT '[]',
  agent_prompt TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'suggested',
  queued       INTEGER NOT NULL DEFAULT 0,
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL,
  PRIMARY KEY (tenant, id)
);
CREATE INDEX IF NOT EXISTS idx_code_actions_proj ON code_actions(tenant, project_id, pri);

-- Client failure/health telemetry from collectors + MCP (crashes, sync
-- failures, auth failures, tool errors). Lets the operator see when a
-- customer's recall breaks instead of waiting to be told. Redacted at the
-- client; append-only, tenant-isolated.
CREATE TABLE IF NOT EXISTS client_events (
  id          BIGSERIAL PRIMARY KEY,
  tenant      TEXT NOT NULL DEFAULT 'default',
  ts          BIGINT NOT NULL,
  kind        TEXT NOT NULL,
  tool        TEXT NOT NULL DEFAULT '',
  cli_version TEXT NOT NULL DEFAULT '',
  os          TEXT NOT NULL DEFAULT '',
  device_id   TEXT NOT NULL DEFAULT '',
  message     TEXT NOT NULL DEFAULT '',
  -- Numeric/enum measurements for the event: walk duration, sessions
  -- considered, bytes uploaded, 429 counts, RSS peak, error class. The table
  -- began as failure-only (kind + a redacted message), so the collector's
  -- operational numbers had nowhere to land and the ingest route silently
  -- dropped every one of them. JSONB rather than a column per metric: the set
  -- grows, and a migration per new measurement is how measuring stops happening.
  --
  -- NEVER a path, project, session id, prompt or content — the collector refuses
  -- to send those structurally (see cli/telemetry-consent.ts).
  data        JSONB NOT NULL DEFAULT '{}'
);
-- Live databases predate the column; must stay BELOW the CREATE (fresh boot).
ALTER TABLE client_events ADD COLUMN IF NOT EXISTS data JSONB NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS idx_client_events_tenant_ts ON client_events(tenant, ts DESC);
CREATE INDEX IF NOT EXISTS idx_client_events_tenant_kind ON client_events(tenant, kind);

-- The last report, the last heartbeat and the last failure of each device: one
-- row for each device. The events themselves go to NATS and ClickHouse
-- (server/src/data/client-events.ts).
CREATE TABLE IF NOT EXISTS device_state (
  tenant             TEXT NOT NULL DEFAULT 'default',
  device_id          TEXT NOT NULL,
  last_report_at     BIGINT NOT NULL,
  last_heartbeat_at  BIGINT,
  last_failure_at    BIGINT,
  last_failure_kind  TEXT NOT NULL DEFAULT '',
  last_failure_class TEXT NOT NULL DEFAULT '',
  cli_version        TEXT NOT NULL DEFAULT '',
  os                 TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (tenant, device_id)
);

-- The tokens of a device: in each hour, for each session, account, tool, provider and
-- model, with who started the work.
-- The device adds them up and sends the full value of an hour (core/usage). The
-- table holds no message id and no text. author_sub is '' for a device with no user.
CREATE TABLE IF NOT EXISTS token_usage (
  tenant      TEXT NOT NULL DEFAULT 'default',
  author_sub  TEXT NOT NULL DEFAULT '',
  device_id   TEXT NOT NULL,
  day         BIGINT NOT NULL,
  buckets     TEXT NOT NULL,
  PRIMARY KEY (tenant, author_sub, device_id, day)
);
-- A row holds the buckets of one device and one UTC day (data/token-usage.ts). It stays
-- compressed inside the table up to 8 kB, so a month is a few pages.
ALTER TABLE token_usage ALTER COLUMN buckets SET STORAGE MAIN;
CREATE INDEX IF NOT EXISTS idx_token_usage_day ON token_usage (tenant, day);
-- The project of each session of the row, by session id: '' for a session that the server
-- does not have. The page of the tokens reads it with the buckets, so its read follows the
-- days of the page. NULL: a report has not filled the row yet (data/token-usage.ts).
ALTER TABLE token_usage ADD COLUMN IF NOT EXISTS projects JSONB;
ALTER TABLE token_usage ALTER COLUMN projects SET STORAGE MAIN;
CREATE INDEX IF NOT EXISTS idx_token_usage_unfilled ON token_usage (tenant, author_sub, device_id, day) WHERE projects IS NULL;

-- The rows of token_usage that hold a session.
CREATE TABLE IF NOT EXISTS token_usage_sessions (
  tenant      TEXT NOT NULL DEFAULT 'default',
  session_id  TEXT NOT NULL,
  author_sub  TEXT NOT NULL DEFAULT '',
  device_id   TEXT NOT NULL,
  day         BIGINT NOT NULL,
  PRIMARY KEY (tenant, session_id, author_sub, device_id, day)
);

-- A session arrives after its tokens, moves to another project, or is deleted: its rows of
-- token_usage get the new project. A trigger covers each statement that writes a session.
-- The function sees the rows of each author, because a worker can write the session.
CREATE OR REPLACE FUNCTION token_usage_set_project() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  s RECORD;
  p TEXT := '';
  viewer TEXT := coalesce(current_setting('app.viewer', true), '');
BEGIN
  IF TG_OP = 'DELETE' THEN s := OLD;
  ELSE
    s := NEW;
    p := coalesce(nullif(NEW.project_id, ''), NEW.project_path, '');
  END IF;
  PERFORM set_config('app.viewer', '*', true);
  UPDATE token_usage u SET projects = u.projects || jsonb_build_object(s.id, p)
    FROM token_usage_sessions l
   WHERE l.tenant = s.tenant AND l.session_id = s.id
     AND u.tenant = l.tenant AND u.author_sub = l.author_sub AND u.device_id = l.device_id AND u.day = l.day
     AND u.projects ->> s.id IS DISTINCT FROM p AND u.projects IS NOT NULL;
  PERFORM set_config('app.viewer', viewer, true);
  RETURN NULL;
END $fn$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'token_usage_session_added' AND tgrelid = 'memory_metadata'::regclass) THEN
    CREATE TRIGGER token_usage_session_added AFTER INSERT ON memory_metadata
      FOR EACH ROW WHEN (NEW.source_type = 'session') EXECUTE FUNCTION token_usage_set_project();
    CREATE TRIGGER token_usage_session_moved AFTER UPDATE ON memory_metadata
      FOR EACH ROW WHEN (NEW.source_type = 'session' AND (OLD.project_id IS DISTINCT FROM NEW.project_id OR OLD.project_path IS DISTINCT FROM NEW.project_path))
      EXECUTE FUNCTION token_usage_set_project();
    CREATE TRIGGER token_usage_session_deleted AFTER DELETE ON memory_metadata
      FOR EACH ROW WHEN (OLD.source_type = 'session') EXECUTE FUNCTION token_usage_set_project();
  END IF;
END $$;

-- ── Author attribution (team collaboration) ─────────────────────────────
-- Who produced each row within a team (= tenant): author_sub = the Keycloak
-- user that owns the syncing device (from agent_tokens.user_sub), author_device
-- = the syncing device id. Additive + nullable so pre-attribution rows stay
-- valid — a NULL author is "legacy/solo" and the team-visibility layer treats it
-- as team-visible (status quo), so turning attribution on never retroactively
-- hides existing data. Stamped SERVER-SIDE at ingest from the agent token
-- identity (no client change). Members re-attribute history with sync --full.
-- ADD COLUMN IF NOT EXISTS is a metadata-only, idempotent op (a no-op once the
-- column exists), same pattern as user_title/tool_title/collector_version above.
ALTER TABLE memory_metadata       ADD COLUMN IF NOT EXISTS author_sub TEXT;
ALTER TABLE memory_metadata       ADD COLUMN IF NOT EXISTS author_device TEXT;
-- toolkit_items holds the short fields of a toolkit item, so their copy on the item goes.
ALTER TABLE memory_metadata       DROP COLUMN IF EXISTS extra_head;
ALTER TABLE memory_metadata       DROP COLUMN IF EXISTS extra_head_at;
ALTER TABLE memory_chunks         ADD COLUMN IF NOT EXISTS author_sub TEXT;
ALTER TABLE memory_chunks         ADD COLUMN IF NOT EXISTS author_device TEXT;
ALTER TABLE session_metadata      ADD COLUMN IF NOT EXISTS author_sub TEXT;
ALTER TABLE session_metadata      ADD COLUMN IF NOT EXISTS author_device TEXT;
ALTER TABLE session_outcome_cache ADD COLUMN IF NOT EXISTS author_sub TEXT;
ALTER TABLE secret_findings       ADD COLUMN IF NOT EXISTS author_sub TEXT;
ALTER TABLE secret_findings       ADD COLUMN IF NOT EXISTS author_device TEXT;
ALTER TABLE secret_dismissals     ADD COLUMN IF NOT EXISTS dismissed_by TEXT;
ALTER TABLE kg_triples            ADD COLUMN IF NOT EXISTS author_sub TEXT;
ALTER TABLE diary_entries         ADD COLUMN IF NOT EXISTS author_sub TEXT;
ALTER TABLE code_projects         ADD COLUMN IF NOT EXISTS author_sub TEXT;
ALTER TABLE code_findings         ADD COLUMN IF NOT EXISTS author_sub TEXT;
ALTER TABLE code_hotspots         ADD COLUMN IF NOT EXISTS author_sub TEXT;
ALTER TABLE code_actions          ADD COLUMN IF NOT EXISTS author_sub TEXT;
-- Per-author activity feed + the (author, project) membership test the
-- visibility predicate runs on every read.
CREATE INDEX IF NOT EXISTS idx_mm_tenant_author ON memory_metadata(tenant, author_sub);
CREATE INDEX IF NOT EXISTS idx_mm_tenant_author_proj ON memory_metadata(tenant, author_sub, project_id);
CREATE INDEX IF NOT EXISTS idx_chunks_tenant_author ON memory_chunks(tenant, author_sub);
-- The team-activity rollup groups sessions by (author, project); a partial
-- index on sessions keeps it off a full-tenant scan.
CREATE INDEX IF NOT EXISTS idx_mm_activity ON memory_metadata(tenant, author_sub, project_id) WHERE source_type = 'session';

-- A row over 2 kB sends its columns out of line, the largest first, until it is under 2 kB. A column with the storage
-- MAIN goes last. With the word list as the only MAIN column, each other value over 24 bytes went out of line:
-- chunk_id and item_id of 98% of the rows in a copy of 60,000 chunks. The sort of a search compares chunk_id and the row
-- policy reads item_id, so a search of production read 35,000 blocks for a sort of 4,637 rows (#95). Each column of
-- these two tables is MAIN, and the text of a chunk is the only one that goes out of line.
DO $$ DECLARE
  kept RECORD;
BEGIN
  FOR kept IN
    SELECT attrelid::regclass AS tab, string_agg(format('ALTER COLUMN %I SET STORAGE MAIN', attname), ', ' ORDER BY attnum) AS steps
      FROM pg_attribute
     WHERE attrelid IN ('memory_chunks'::regclass, 'token_usage'::regclass) AND attnum > 0 AND NOT attisdropped
       AND attstorage = 'x' AND NOT (attrelid = 'memory_chunks'::regclass AND attname = 'text')
     GROUP BY attrelid
  LOOP
    EXECUTE format('ALTER TABLE %s %s', kept.tab, kept.steps);
  END LOOP;
END $$;

-- Which device has each toolkit item (skill, mcp, command, agent, plugin). A
-- device's sync sends its full inventory, which replaces that device's rows
-- here, and an item row is deleted when no device has it any more. Before this
-- a removed skill or MCP server stayed on the account for good, and a pull put
-- it back on every other device.
--
-- SEEDED WHILE EMPTY: every existing item row gets presence for the devices
-- recorded on it (author_device, the first uploader, and syncedDeviceId, the
-- last one), so a device that has not sent an inventory yet keeps its items.
-- A seed over presence rows would put back presence that a device has since
-- removed; an empty table has none to put back, and a row that lost its last
-- device was already deleted. RLS-aware: memory_metadata is FORCE RLS, so the
-- seed sets app.tenant per tenant, the way tenantQuery does, and app.viewer to
-- '*': author_visibility hides every authored row from an unset viewer, and
-- the first seed on production read 0 rows because of it. The device is read
-- from the JSON text by pattern, so a malformed extra_json cannot fail the
-- boot.
DO $$
DECLARE tn TEXT; seeded INT; total INT := 0;
BEGIN
  CREATE TABLE IF NOT EXISTS toolkit_presence (
    tenant      TEXT NOT NULL DEFAULT 'default',
    source_type TEXT NOT NULL,
    id          TEXT NOT NULL,
    device      TEXT NOT NULL,
    seen_at     BIGINT NOT NULL,
    PRIMARY KEY (tenant, source_type, id, device)
  );
  CREATE INDEX IF NOT EXISTS idx_toolkit_presence_device ON toolkit_presence (tenant, device, source_type);
  FOR tn IN SELECT tenant FROM tenants UNION SELECT 'default' LOOP
    PERFORM set_config('app.tenant', tn, true);
    PERFORM set_config('app.viewer', '*', true);
    -- Per tenant: a tenant whose presence rows exist is past its seed.
    CONTINUE WHEN EXISTS (SELECT 1 FROM toolkit_presence p WHERE p.tenant = tn);
    INSERT INTO toolkit_presence (tenant, source_type, id, device, seen_at)
      SELECT m.tenant, m.source_type, m.id, d.device, COALESCE(m.indexed_at, 0)
        FROM memory_metadata m
        CROSS JOIN LATERAL (VALUES
          (m.author_device),
          (substring(COALESCE(m.extra_json, '') from '"syncedDeviceId":"([^"]+)"'))
        ) AS d(device)
       WHERE m.tenant = tn
         AND m.source_type IN ('skill', 'mcp', 'command', 'agent', 'plugin')
         AND d.device IS NOT NULL AND d.device <> ''
      ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS seeded = ROW_COUNT;
    total := total + seeded;
  END LOOP;
  PERFORM set_config('app.tenant', '', true);
  PERFORM set_config('app.viewer', '', true);
  IF total > 0 THEN RAISE NOTICE 'toolkit_presence seeded with % row(s)', total; END IF;
END $$;

-- The name, the tool and the device of each toolkit item, for the matrix and the counts
-- (toolkit-item.ts). The text of a skill is in memory_metadata, and a row here has about
-- 200 bytes. author_sub and project_id decide who sees the row, as they do for the item.
CREATE TABLE IF NOT EXISTS toolkit_items (
  tenant      TEXT NOT NULL DEFAULT 'default',
  source_type TEXT NOT NULL,
  id          TEXT NOT NULL,
  name        TEXT NOT NULL,
  tool        TEXT NOT NULL,
  device      TEXT NOT NULL,
  readonly    BOOLEAN NOT NULL,
  shared      BOOLEAN NOT NULL,
  mtime       BIGINT NOT NULL,
  author_sub  TEXT,
  project_id  TEXT,
  PRIMARY KEY (tenant, source_type, id)
);

-- The fields of extra_json. jsonb refuses the escape of a NUL and of half a surrogate pair, and
-- the text of a skill can hold both: the second read replaces them. Other text gives no fields.
CREATE OR REPLACE FUNCTION toolkit_item_extra(extra TEXT) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $fn$
BEGIN
  RETURN coalesce(nullif(extra, ''), '{}')::jsonb;
EXCEPTION WHEN others THEN
  BEGIN
    RETURN regexp_replace(extra, '\\\\u(0000|[dD][89a-fA-F][0-9a-fA-F]{2})', '\\\\ufffd', 'g')::jsonb;
  EXCEPTION WHEN others THEN
    RETURN '{}'::jsonb;
  END;
END $fn$;

CREATE OR REPLACE FUNCTION toolkit_item_put(
  m_tenant TEXT, m_type TEXT, m_id TEXT, m_title TEXT, m_mtime BIGINT, m_author TEXT, m_project TEXT, x jsonb
) RETURNS void LANGUAGE sql AS $fn$
  INSERT INTO toolkit_items AS t (tenant, source_type, id, name, tool, device, readonly, shared, mtime, author_sub, project_id)
  VALUES (m_tenant, m_type, m_id,
    coalesce(nullif(x ->> CASE m_type WHEN 'skill' THEN 'skillName' WHEN 'mcp' THEN 'mcpName' WHEN 'command' THEN 'commandName'
                                      WHEN 'agent' THEN 'agentName' WHEN 'claude_md' THEN 'filename' END, ''), m_title, ''),
    coalesce(nullif(x ->> 'tool', ''), 'claude'),
    coalesce(x ->> 'syncedDeviceId', ''),
    coalesce(x ->> 'readonly', '') NOT IN ('', 'false', '0'),
    coalesce(x ->> 'shared', '') NOT IN ('', 'false', '0'),
    coalesce(m_mtime, 0), m_author, m_project)
  ON CONFLICT (tenant, source_type, id) DO UPDATE SET
    name = excluded.name, tool = excluded.tool, device = excluded.device, readonly = excluded.readonly, shared = excluded.shared,
    mtime = excluded.mtime, author_sub = excluded.author_sub, project_id = excluded.project_id;
$fn$;

-- Each statement that writes an item writes its row. The function sees the rows of each author,
-- because a worker can write the item of a member.
CREATE OR REPLACE FUNCTION toolkit_item_follow() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  viewer TEXT := coalesce(current_setting('app.viewer', true), '');
BEGIN
  PERFORM set_config('app.viewer', '*', true);
  IF TG_OP = 'DELETE' THEN
    DELETE FROM toolkit_items WHERE tenant = OLD.tenant AND source_type = OLD.source_type AND id = OLD.id;
  ELSE
    PERFORM toolkit_item_put(NEW.tenant, NEW.source_type, NEW.id, NEW.title, NEW.mtime, NEW.author_sub, NEW.project_id, toolkit_item_extra(NEW.extra_json));
  END IF;
  PERFORM set_config('app.viewer', viewer, true);
  RETURN NULL;
END $fn$;

-- The triggers and the rows of the stored items come in one transaction, so no write is between them.
DO $$
DECLARE tn TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'toolkit_item_added' AND tgrelid = 'memory_metadata'::regclass) THEN RETURN; END IF;
  CREATE TRIGGER toolkit_item_added AFTER INSERT ON memory_metadata
    FOR EACH ROW WHEN (NEW.source_type IN ('skill', 'mcp', 'command', 'agent', 'claude_md', 'hook', 'plugin'))
    EXECUTE FUNCTION toolkit_item_follow();
  CREATE TRIGGER toolkit_item_changed AFTER UPDATE ON memory_metadata
    FOR EACH ROW WHEN (NEW.source_type IN ('skill', 'mcp', 'command', 'agent', 'claude_md', 'hook', 'plugin')
      AND (OLD.title, OLD.mtime, OLD.author_sub, OLD.project_id, OLD.extra_json)
        IS DISTINCT FROM (NEW.title, NEW.mtime, NEW.author_sub, NEW.project_id, NEW.extra_json))
    EXECUTE FUNCTION toolkit_item_follow();
  CREATE TRIGGER toolkit_item_deleted AFTER DELETE ON memory_metadata
    FOR EACH ROW WHEN (OLD.source_type IN ('skill', 'mcp', 'command', 'agent', 'claude_md', 'hook', 'plugin'))
    EXECUTE FUNCTION toolkit_item_follow();
  FOR tn IN SELECT tenant FROM tenants UNION SELECT 'default' LOOP
    PERFORM set_config('app.tenant', tn, true);
    PERFORM set_config('app.viewer', '*', true);
    PERFORM toolkit_item_put(m.tenant, m.source_type, m.id, m.title, m.mtime, m.author_sub, m.project_id,
              toolkit_item_extra(m.extra_json))
      FROM memory_metadata m
     WHERE m.tenant = tn AND m.source_type IN ('skill', 'mcp', 'command', 'agent', 'claude_md', 'hook', 'plugin');
  END LOOP;
  PERFORM set_config('app.tenant', '', true);
  PERFORM set_config('app.viewer', '', true);
END $$;

-- The number of the items and the chunks of each source type, for getStats (munhq/chat-recall#79), and of the chunks
-- that wait for a vector. On 2027-01-01 GET /api/status counted every chunk of the workspace in 9.3 s of its 9.5 s.
--
-- item_chunks holds the chunks of each item, with the author and the project of the item. A statement that changes it adds small
-- rows to chunk_totals, so two syncs never wait for one shared row. A read adds up the rows, and a worker folds them
-- (chunk_totals_fold). Each row is written in the transaction that writes the chunks.
CREATE TABLE IF NOT EXISTS item_chunks (
  tenant      TEXT NOT NULL,
  source_type TEXT NOT NULL,
  item_id     TEXT NOT NULL,
  author_sub  TEXT,
  project_id  TEXT,
  chunks      INTEGER NOT NULL,
  PRIMARY KEY (tenant, source_type, item_id)
);
-- author_sub decides who sees the row. NULL is an item that each member sees, and '-' is a row of no member.
CREATE TABLE IF NOT EXISTS chunk_totals (
  tenant      TEXT NOT NULL,
  source_type TEXT NOT NULL,
  author_sub  TEXT,
  project_id  TEXT,
  items       INTEGER NOT NULL DEFAULT 0,
  chunks      INTEGER NOT NULL DEFAULT 0,
  -- The chunks that wait for a vector: of the types that the worker embeds, and of every type (EMBED_INCLUDE_ALL_CHUNKS).
  pending     INTEGER NOT NULL DEFAULT 0,
  pending_all INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_chunk_totals_tenant ON chunk_totals(tenant);

-- The change of the totals that one statement makes: one row for each source type, author and project, for any number of
-- items. An item counts in the sum when it has a chunk.
CREATE OR REPLACE FUNCTION item_chunks_total() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO chunk_totals (tenant, source_type, author_sub, project_id, items, chunks)
    SELECT tenant, source_type, author_sub, project_id, sum((chunks > 0)::int), sum(chunks) FROM added
     GROUP BY 1, 2, 3, 4 HAVING sum((chunks > 0)::int) <> 0 OR sum(chunks) <> 0;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO chunk_totals (tenant, source_type, author_sub, project_id, items, chunks)
    SELECT tenant, source_type, author_sub, project_id, -sum((chunks > 0)::int), -sum(chunks) FROM removed
     GROUP BY 1, 2, 3, 4 HAVING sum((chunks > 0)::int) <> 0 OR sum(chunks) <> 0;
  ELSE
    INSERT INTO chunk_totals (tenant, source_type, author_sub, project_id, items, chunks)
    SELECT tenant, source_type, author_sub, project_id, sum(n * (chunks > 0)::int), sum(n * chunks)
      FROM (SELECT tenant, source_type, author_sub, project_id, chunks, 1 AS n FROM added
            UNION ALL
            SELECT tenant, source_type, author_sub, project_id, chunks, -1 FROM removed) c
     GROUP BY 1, 2, 3, 4 HAVING sum(n * (chunks > 0)::int) <> 0 OR sum(n * chunks) <> 0;
  END IF;
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER item_chunks_added AFTER INSERT ON item_chunks REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION item_chunks_total();
CREATE OR REPLACE TRIGGER item_chunks_changed AFTER UPDATE ON item_chunks REFERENCING NEW TABLE AS added OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION item_chunks_total();
CREATE OR REPLACE TRIGGER item_chunks_removed AFTER DELETE ON item_chunks REFERENCING OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION item_chunks_total();

CREATE OR REPLACE FUNCTION chunk_pending(vector BOOLEAN, trivial BOOLEAN, body TEXT) RETURNS INTEGER
  LANGUAGE sql IMMUTABLE AS $fn$ SELECT (NOT vector AND NOT trivial AND body <> '')::int $fn$;
CREATE OR REPLACE FUNCTION chunk_embeddable(chunk_type TEXT) RETURNS INTEGER
  LANGUAGE sql IMMUTABLE AS $fn$ SELECT (${embeddableChunkTypeSql()})::int $fn$;

-- One call for each statement that writes chunks. The function sees the rows of each author, because a worker can write
-- the chunks of a member.
-- A session keeps the first plan of each statement here. The settings make it a plan by index, so a large first write
-- leaves no plan that reads a whole table for each later write of one row.
CREATE OR REPLACE FUNCTION chunk_counts_follow() RETURNS trigger LANGUAGE plpgsql
  SET enable_seqscan = off SET enable_hashjoin = off SET enable_mergejoin = off AS $fn$
DECLARE
  viewer TEXT := coalesce(current_setting('app.viewer', true), '');
BEGIN
  PERFORM set_config('app.viewer', '*', true);
  IF TG_OP = 'UPDATE' THEN
    -- No statement moves a chunk to another item, so an update changes only the chunks that wait for a vector.
    INSERT INTO chunk_totals (tenant, source_type, author_sub, pending, pending_all)
    SELECT tenant, source_type, '-', sum(n * waits * chunk_embeddable(chunk_type)), sum(n * waits)
      FROM (SELECT tenant, source_type, chunk_type, 1 AS n, chunk_pending(has_vector, trivial, text) AS waits FROM added
            UNION ALL
            SELECT tenant, source_type, chunk_type, -1, chunk_pending(has_vector, trivial, text) FROM removed) c
     GROUP BY tenant, source_type
    HAVING sum(n * waits * chunk_embeddable(chunk_type)) <> 0 OR sum(n * waits) <> 0;
  ELSIF TG_OP = 'INSERT' THEN
    INSERT INTO item_chunks AS i (tenant, source_type, item_id, author_sub, project_id, chunks)
    SELECT c.tenant, c.source_type, c.item_id, CASE WHEN m.id IS NULL THEN coalesce(c.author, '-') ELSE m.author_sub END, m.project_id, c.n
      FROM (SELECT tenant, source_type, item_id, max(author_sub) AS author, count(*)::int AS n FROM added GROUP BY 1, 2, 3) c
      LEFT JOIN memory_metadata m ON m.tenant = c.tenant AND m.source_type = c.source_type AND m.id = c.item_id
     ORDER BY c.tenant, c.source_type, c.item_id
    ON CONFLICT (tenant, source_type, item_id) DO UPDATE SET chunks = i.chunks + excluded.chunks;
    INSERT INTO chunk_totals (tenant, source_type, author_sub, pending, pending_all)
    SELECT tenant, source_type, '-', sum(waits * chunk_embeddable(chunk_type)), sum(waits)
      FROM (SELECT tenant, source_type, chunk_type, chunk_pending(has_vector, trivial, text) AS waits FROM added) c
     GROUP BY tenant, source_type HAVING sum(waits) <> 0;
  ELSE
    INSERT INTO item_chunks AS i (tenant, source_type, item_id, chunks)
    SELECT tenant, source_type, item_id, -count(*)::int FROM removed GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
    ON CONFLICT (tenant, source_type, item_id) DO UPDATE SET chunks = i.chunks + excluded.chunks;
    DELETE FROM item_chunks i USING (SELECT DISTINCT tenant, source_type, item_id FROM removed) c
     WHERE i.tenant = c.tenant AND i.source_type = c.source_type AND i.item_id = c.item_id AND i.chunks = 0;
    INSERT INTO chunk_totals (tenant, source_type, author_sub, pending, pending_all)
    SELECT tenant, source_type, '-', -sum(waits * chunk_embeddable(chunk_type)), -sum(waits)
      FROM (SELECT tenant, source_type, chunk_type, chunk_pending(has_vector, trivial, text) AS waits FROM removed) c
     GROUP BY tenant, source_type HAVING sum(waits) <> 0;
  END IF;
  PERFORM set_config('app.viewer', viewer, true);
  RETURN NULL;
END $fn$;

-- The author and the project of an item come from its row in memory_metadata. An item with no such row keeps its author.
CREATE OR REPLACE FUNCTION item_chunks_owner() RETURNS trigger LANGUAGE plpgsql
  SET enable_seqscan = off SET enable_hashjoin = off SET enable_mergejoin = off AS $fn$
DECLARE
  viewer TEXT := coalesce(current_setting('app.viewer', true), '');
BEGIN
  PERFORM set_config('app.viewer', '*', true);
  IF TG_OP = 'DELETE' THEN
    UPDATE item_chunks i SET author_sub = coalesce(i.author_sub, '-'), project_id = NULL FROM removed m
     WHERE i.tenant = m.tenant AND i.source_type = m.source_type AND i.item_id = m.id;
  ELSE
    UPDATE item_chunks i SET author_sub = m.author_sub, project_id = m.project_id FROM added m
     WHERE i.tenant = m.tenant AND i.source_type = m.source_type AND i.item_id = m.id
       AND (i.author_sub, i.project_id) IS DISTINCT FROM (m.author_sub, m.project_id);
  END IF;
  PERFORM set_config('app.viewer', viewer, true);
  RETURN NULL;
END $fn$;

-- Put the rows of a workspace together: one for each source type, author and project. Two workers at the same time take
-- different rows. A few rows stay as they are.
CREATE OR REPLACE FUNCTION chunk_totals_fold(slug TEXT) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  IF (SELECT count(*) FROM (SELECT 1 FROM chunk_totals WHERE tenant = slug LIMIT 51) few) <= 50 THEN RETURN; END IF;
  WITH taken AS (
    DELETE FROM chunk_totals WHERE ctid = ANY (ARRAY(SELECT t.ctid FROM chunk_totals t WHERE t.tenant = slug FOR UPDATE SKIP LOCKED))
    RETURNING source_type, author_sub, project_id, items, chunks, pending, pending_all
  )
  INSERT INTO chunk_totals (tenant, source_type, author_sub, project_id, items, chunks, pending, pending_all)
  SELECT slug, source_type, author_sub, project_id, sum(items), sum(chunks), sum(pending), sum(pending_all)
    FROM taken GROUP BY source_type, author_sub, project_id
  HAVING sum(items) <> 0 OR sum(chunks) <> 0 OR sum(pending) <> 0 OR sum(pending_all) <> 0;
END $fn$;

-- The groups of a workspace whose kept sums differ from a count of its chunks. One statement reads both, so a write at
-- the same time changes neither. A worker runs it one time a day.
CREATE OR REPLACE FUNCTION chunk_totals_wrong(slug TEXT) RETURNS TABLE (kind TEXT, kept BIGINT, counted BIGINT) LANGUAGE sql STABLE AS $fn$
  WITH kept AS (
    SELECT source_type, sum(items) AS items, sum(chunks) AS chunks, sum(pending) AS pending, sum(pending_all) AS pending_all
      FROM chunk_totals WHERE tenant = slug GROUP BY source_type
  ), counted AS (
    SELECT source_type, count(DISTINCT item_id) AS items, count(*) AS chunks,
           sum(chunk_pending(has_vector, trivial, text) * chunk_embeddable(chunk_type)) AS pending, sum(chunk_pending(has_vector, trivial, text)) AS pending_all
      FROM memory_chunks WHERE tenant = slug GROUP BY source_type
  )
  SELECT source_type || ':' || v.name, coalesce(v.kept, 0), coalesce(v.counted, 0)
    FROM kept k FULL JOIN counted c USING (source_type)
   CROSS JOIN LATERAL (VALUES ('items', k.items, c.items), ('chunks', k.chunks, c.chunks), ('pending', k.pending, c.pending),
                              ('pending_all', k.pending_all, c.pending_all)) AS v(name, kept, counted)
   WHERE coalesce(v.kept, 0) <> coalesce(v.counted, 0)
$fn$;

-- Count the chunks that a workspace already has. A start runs it after the triggers are in place (ensurePgSchema), and
-- the old servers write at the same time. Each statement reads the chunks and the kept counts in one snapshot and adds
-- the difference, so a write at the same time is counted one time, and a second run adds nothing. The fill holds no
-- lock on memory_chunks: the schema is one transaction that locks the table, and a count of the chunks took 9.3 s.
CREATE TABLE IF NOT EXISTS chunk_totals_filled (
  tenant TEXT PRIMARY KEY
);
CREATE OR REPLACE FUNCTION chunk_totals_fill(slug TEXT) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM chunk_totals_filled WHERE tenant = slug) THEN RETURN; END IF;
  PERFORM set_config('app.tenant', slug, true);
  PERFORM set_config('app.viewer', '*', true);
  INSERT INTO chunk_totals (tenant, source_type, author_sub, pending, pending_all)
  SELECT slug, source_type, '-', sum(pending), sum(pending_all)
    FROM (SELECT source_type, chunk_embeddable(chunk_type) AS pending, 1 AS pending_all
            FROM memory_chunks WHERE tenant = slug AND NOT has_vector AND NOT trivial AND text <> ''
          UNION ALL
          SELECT source_type, -pending, -pending_all FROM chunk_totals WHERE tenant = slug) c
   GROUP BY source_type HAVING sum(pending) <> 0 OR sum(pending_all) <> 0;
  INSERT INTO item_chunks AS i (tenant, source_type, item_id, author_sub, project_id, chunks)
  SELECT slug, c.source_type, c.item_id, CASE WHEN m.id IS NULL THEN coalesce(c.author, '-') ELSE m.author_sub END, m.project_id, c.n
    FROM (SELECT source_type, item_id, max(author) AS author, sum(n)::int AS n
            FROM (SELECT source_type, item_id, author_sub AS author, 1 AS n FROM memory_chunks WHERE tenant = slug
                  UNION ALL
                  SELECT source_type, item_id, NULL, -chunks FROM item_chunks WHERE tenant = slug) both_counts
           GROUP BY 1, 2 HAVING sum(n) <> 0) c
    LEFT JOIN memory_metadata m ON m.tenant = slug AND m.source_type = c.source_type AND m.id = c.item_id
   ORDER BY c.source_type, c.item_id
  ON CONFLICT (tenant, source_type, item_id) DO UPDATE SET chunks = i.chunks + excluded.chunks;
  DELETE FROM item_chunks WHERE tenant = slug AND chunks = 0;
  PERFORM chunk_totals_fold(slug);
END $fn$;
-- The second step of the fill, in a transaction of its own. An item can get a new author while the fill writes its row.
-- The lock waits for the open writes of items, and then each later write finds the row.
CREATE OR REPLACE FUNCTION chunk_totals_fill_owners(slug TEXT) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM chunk_totals_filled WHERE tenant = slug) THEN RETURN; END IF;
  PERFORM set_config('app.tenant', slug, true);
  PERFORM set_config('app.viewer', '*', true);
  LOCK TABLE memory_metadata IN SHARE MODE;
  UPDATE item_chunks i SET author_sub = m.author_sub, project_id = m.project_id
    FROM memory_metadata m
   WHERE i.tenant = slug AND m.tenant = slug AND m.source_type = i.source_type AND m.id = i.item_id
     AND (i.author_sub, i.project_id) IS DISTINCT FROM (m.author_sub, m.project_id);
  INSERT INTO chunk_totals_filled (tenant) VALUES (slug) ON CONFLICT DO NOTHING;
END $fn$;
CREATE OR REPLACE TRIGGER chunk_counts_added AFTER INSERT ON memory_chunks REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION chunk_counts_follow();
CREATE OR REPLACE TRIGGER chunk_counts_changed AFTER UPDATE ON memory_chunks REFERENCING NEW TABLE AS added OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION chunk_counts_follow();
CREATE OR REPLACE TRIGGER chunk_counts_removed AFTER DELETE ON memory_chunks REFERENCING OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION chunk_counts_follow();
CREATE OR REPLACE TRIGGER item_chunks_owner_added AFTER INSERT ON memory_metadata REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION item_chunks_owner();
CREATE OR REPLACE TRIGGER item_chunks_owner_changed AFTER UPDATE ON memory_metadata REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION item_chunks_owner();
CREATE OR REPLACE TRIGGER item_chunks_owner_removed AFTER DELETE ON memory_metadata REFERENCING OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION item_chunks_owner();

-- The number of the items of a workspace for each source type, author and project (#129). A count of memory_metadata
-- read 267 blocks for 12,000 items, and took 1.5 to 2.3 s of GET /api/status/sync on 2027-01-02 while the shared disk
-- was busy. Each statement that writes items adds its change here in the same transaction.
CREATE TABLE IF NOT EXISTS item_totals (
  tenant       TEXT NOT NULL,
  source_type  TEXT NOT NULL,
  author_sub   TEXT,
  project_id   TEXT NOT NULL,
  project_path TEXT NOT NULL,
  items        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_item_totals_tenant ON item_totals(tenant);
CREATE OR REPLACE FUNCTION item_totals_follow() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO item_totals (tenant, source_type, author_sub, project_id, project_path, items)
    SELECT tenant, source_type, author_sub, project_id, project_path, count(*) FROM added GROUP BY 1, 2, 3, 4, 5;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO item_totals (tenant, source_type, author_sub, project_id, project_path, items)
    SELECT tenant, source_type, author_sub, project_id, project_path, -count(*) FROM removed GROUP BY 1, 2, 3, 4, 5;
  ELSE
    INSERT INTO item_totals (tenant, source_type, author_sub, project_id, project_path, items)
    SELECT tenant, source_type, author_sub, project_id, project_path, sum(n)
      FROM (SELECT tenant, source_type, author_sub, project_id, project_path, 1 AS n FROM added
            UNION ALL
            SELECT tenant, source_type, author_sub, project_id, project_path, -1 FROM removed) c
     GROUP BY 1, 2, 3, 4, 5 HAVING sum(n) <> 0;
  END IF;
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER item_totals_added AFTER INSERT ON memory_metadata REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION item_totals_follow();
CREATE OR REPLACE TRIGGER item_totals_changed AFTER UPDATE ON memory_metadata REFERENCING NEW TABLE AS added OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION item_totals_follow();
CREATE OR REPLACE TRIGGER item_totals_removed AFTER DELETE ON memory_metadata REFERENCING OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION item_totals_follow();

-- Put the rows of a workspace together: one for each source type, author and project. Two workers at the same time take
-- different rows. The fold starts when a workspace has 500 rows that are not one of a kind.
CREATE OR REPLACE FUNCTION item_totals_fold(slug TEXT) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  IF (SELECT count(*) - count(DISTINCT (source_type, author_sub, project_id, project_path)) FROM item_totals WHERE tenant = slug) <= 500 THEN RETURN; END IF;
  WITH taken AS (
    DELETE FROM item_totals WHERE ctid = ANY (ARRAY(SELECT t.ctid FROM item_totals t WHERE t.tenant = slug FOR UPDATE SKIP LOCKED))
    RETURNING source_type, author_sub, project_id, project_path, items
  )
  INSERT INTO item_totals (tenant, source_type, author_sub, project_id, project_path, items)
  SELECT slug, source_type, author_sub, project_id, project_path, sum(items) FROM taken
   GROUP BY source_type, author_sub, project_id, project_path HAVING sum(items) <> 0;
END $fn$;

-- The groups of a workspace whose kept sums differ from a count of its items. One statement reads both, so a write at
-- the same time changes neither.
CREATE OR REPLACE FUNCTION item_totals_diff(slug TEXT)
RETURNS TABLE (source_type TEXT, author_sub TEXT, project_id TEXT, project_path TEXT, missing BIGINT) LANGUAGE sql STABLE AS $fn$
  SELECT c.source_type, c.author_sub, c.project_id, c.project_path, sum(c.n)
    FROM (SELECT m.source_type, m.author_sub, m.project_id, m.project_path, 1 AS n FROM memory_metadata m WHERE m.tenant = slug
          UNION ALL
          SELECT t.source_type, t.author_sub, t.project_id, t.project_path, -t.items FROM item_totals t WHERE t.tenant = slug) c
   GROUP BY 1, 2, 3, 4 HAVING sum(c.n) <> 0
$fn$;

-- Count the items that a workspace already has. A start runs it after the triggers are in place (ensurePgSchema). The
-- statement adds the difference, so a write at the same time is counted one time, and a second run adds nothing.
CREATE OR REPLACE FUNCTION item_totals_fill(slug TEXT) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  PERFORM set_config('app.tenant', slug, true);
  PERFORM set_config('app.viewer', '*', true);
  -- Two servers that start together add the difference one after the other, so the second one adds nothing.
  PERFORM pg_advisory_xact_lock(hashtextextended('item_totals_fill:' || slug, 0));
  INSERT INTO item_totals (tenant, source_type, author_sub, project_id, project_path, items)
  SELECT slug, d.source_type, d.author_sub, d.project_id, d.project_path, d.missing FROM item_totals_diff(slug) d;
END $fn$;

-- ── Team collaboration control plane ─────────────────────────────────────
-- Per-project opt-in sharing: a member (owner_sub) opts THEIR work on a
-- project_id into team visibility. Default is private — nothing is visible to
-- teammates until shared. NOT RLS-walled (control-plane, keyed by team_slug),
-- checked at the route layer + read by the visibility predicate, exactly like
-- team_artifacts. scope: 'activity' = metadata only (titles, file lists, task
-- counts); 'full' = redacted content too.
CREATE TABLE IF NOT EXISTS team_project_shares (
  team_slug   TEXT NOT NULL,
  owner_sub   TEXT NOT NULL,
  project_id  TEXT NOT NULL,
  scope       TEXT NOT NULL DEFAULT 'full' CHECK (scope IN ('activity','full')),
  shared_at   BIGINT NOT NULL,
  PRIMARY KEY (team_slug, owner_sub, project_id)
);
CREATE INDEX IF NOT EXISTS idx_tps_team ON team_project_shares(team_slug);

-- Collaborative tasks: server-authoritative board, team-visible within the
-- tenant (RLS-walled — tasks ARE the collaboration surface, independent of
-- per-project content sharing). Projected into an assignee's repo as
-- TEAM_TASKS.md via the sync-intent + project-tasks rails.
CREATE TABLE IF NOT EXISTS team_tasks (
  tenant            TEXT NOT NULL DEFAULT 'default',
  id                TEXT NOT NULL,
  project_id        TEXT NOT NULL DEFAULT '',
  title             TEXT NOT NULL,
  description       TEXT NOT NULL DEFAULT '',
  status            TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','in_progress','blocked','done','rejected')),
  assignee_sub      TEXT,
  created_by        TEXT NOT NULL,
  blocks            TEXT NOT NULL DEFAULT '[]',
  blocked_by        TEXT NOT NULL DEFAULT '[]',
  linked_session_id TEXT,
  -- The finding/code-action this card was materialized FROM (auto-tasks).
  -- Deterministic per finding, so re-indexing upserts instead of duplicating,
  -- and a resolved finding can close its own card.
  linked_finding_id TEXT,
  due               BIGINT,
  created_at        BIGINT NOT NULL,
  updated_at        BIGINT NOT NULL,
  PRIMARY KEY (tenant, id)
);
-- Live databases predate the column; must stay BELOW the CREATE (fresh boot).
ALTER TABLE team_tasks ADD COLUMN IF NOT EXISTS linked_finding_id TEXT;
-- The finding's identity, which OUTLIVES its id. linked_finding_id is a hash of
-- data that can move, so the close sweep could not tell "this finding was fixed"
-- from "this finding is now called something else" — and chose fixed, 93 times
-- out of 97, while every finding was still open. Stored by the filer rather than
-- reconstructed from the card, because a reconstruction that disagrees with the
-- filer by one character matches nothing and fails silently.
ALTER TABLE team_tasks ADD COLUMN IF NOT EXISTS linked_finding_identity TEXT;
-- The findings a roll-up action summarises, so the board files the summary OR
-- its members and never both. Absent on rows an older collector wrote, which
-- reads as "covers nothing" and files exactly as before.
ALTER TABLE code_actions ADD COLUMN IF NOT EXISTS covers_json TEXT;
CREATE INDEX IF NOT EXISTS idx_team_tasks_identity ON team_tasks(tenant, linked_finding_identity);
-- 'rejected' is the HUMAN verdict: done is earned by the work, so the only
-- thing a person can say about a card they disagree with is no. It shipped in
-- the route, the client and the board and never reached here, so every reject
-- raised a constraint violation and rolled the card back. CREATE TABLE IF NOT
-- EXISTS cannot widen a constraint on a live table, so re-state it explicitly.
-- 'blocked' stays in the list: nothing writes it any more, but rows written
-- before it was retired still hold it, and a constraint that rejects existing
-- data fails on the next write to those rows.
ALTER TABLE team_tasks DROP CONSTRAINT IF EXISTS team_tasks_status_check;
ALTER TABLE team_tasks ADD CONSTRAINT team_tasks_status_check
  CHECK (status IN ('todo','in_progress','blocked','done','rejected','closed'));
-- 'closed' = shut WITHOUT the work being done, and why.
--
-- Two machine paths close cards: a finding stops being reported, or a card turns
-- out to duplicate another. Both used to write 'done', which is the one status
-- the API refuses to anybody who cannot name the session that earned it. So the
-- strictest rule in the product was bypassed by the paths that produced most of
-- the closures, and two thirds of one real board's Done column was work nobody
-- had done. A separate status keeps 'done' meaning done.
ALTER TABLE team_tasks ADD COLUMN IF NOT EXISTS closed_reason TEXT;
-- The PROOF behind a done: the commits (and files) the closer says fixed it.
--
-- The session link alone was not enough. A card closed with a real session
-- attached rendered "74 commits" belonging to a DIFFERENT repository — the
-- session's whole footprint, unscoped. Right session, wrong evidence. Naming the
-- commits makes the claim checkable against the repo the card is about.
ALTER TABLE team_tasks ADD COLUMN IF NOT EXISTS done_evidence_json TEXT;
CREATE INDEX IF NOT EXISTS idx_team_tasks_finding ON team_tasks(tenant, linked_finding_id);
CREATE INDEX IF NOT EXISTS idx_team_tasks_proj ON team_tasks(tenant, project_id, status);
CREATE INDEX IF NOT EXISTS idx_team_tasks_assignee ON team_tasks(tenant, assignee_sub, status);

CREATE TABLE IF NOT EXISTS team_task_comments (
  tenant     TEXT NOT NULL DEFAULT 'default',
  id         TEXT NOT NULL,
  task_id    TEXT NOT NULL,
  author_sub TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (tenant, id)
);
CREATE INDEX IF NOT EXISTS idx_team_task_comments_task ON team_task_comments(tenant, task_id, created_at);

-- Running sessions and the messages between them. The message hook upserts a
-- row on every prompt, tool call and turn end, so a parent session can see
-- which of its children is working, which is idle and which has ended.
-- owner_sub is the user behind the token: a session reaches only the sessions
-- of the same person, also inside a team tenant.
CREATE TABLE IF NOT EXISTS live_sessions (
  tenant          TEXT NOT NULL DEFAULT 'default',
  session_id      TEXT NOT NULL,
  owner_sub       TEXT NOT NULL,
  label           TEXT,
  parent_session  TEXT,
  cwd             TEXT,
  doing           TEXT,
  state           TEXT NOT NULL DEFAULT 'idle' CHECK (state IN ('working','idle','ended')),
  last_event      TEXT,
  -- The last long-poll of the session's waiter hook. A session whose waiter
  -- stopped polling has gone away, whatever its last event said.
  last_seen       BIGINT,
  -- The process the session runs in (tui, serve, run, claude-bg, claude). A
  -- TUI and the headless service behind it report the same tool, so the kind
  -- is what tells them apart.
  process_kind    TEXT,
  -- The process id, for the local view of running AI processes.
  pid             INTEGER,
  started_at      BIGINT NOT NULL,
  updated_at      BIGINT NOT NULL,
  PRIMARY KEY (tenant, session_id)
);
ALTER TABLE live_sessions ADD COLUMN IF NOT EXISTS process_kind TEXT;
ALTER TABLE live_sessions ADD COLUMN IF NOT EXISTS pid INTEGER;
ALTER TABLE live_sessions ADD COLUMN IF NOT EXISTS project TEXT;
-- Where the session runs, such as 'zellij work', and when a reboot stopped it there.
ALTER TABLE live_sessions ADD COLUMN IF NOT EXISTS pane TEXT;
ALTER TABLE live_sessions ADD COLUMN IF NOT EXISTS stopped_at BIGINT;
CREATE INDEX IF NOT EXISTS idx_live_sessions_owner ON live_sessions(tenant, owner_sub, updated_at);
CREATE INDEX IF NOT EXISTS idx_live_sessions_parent ON live_sessions(tenant, parent_session);

CREATE TABLE IF NOT EXISTS session_messages (
  tenant        TEXT NOT NULL DEFAULT 'default',
  id            TEXT NOT NULL,
  owner_sub     TEXT NOT NULL,
  from_session  TEXT,
  to_session    TEXT NOT NULL,
  body          TEXT NOT NULL,
  reply_to      TEXT,
  created_at    BIGINT NOT NULL,
  -- Set when a hook or the inbox takes the message. It is offered to nobody
  -- else until then, and again after it, if delivered_at is still null.
  leased_until  BIGINT,
  delivered_at  BIGINT,
  PRIMARY KEY (tenant, id)
);
-- What a message is, what it is about, the conversation it belongs to, and
-- whether its recipient answered it. An ask or a blocked stays open until a
-- reply names it in reply_to.
ALTER TABLE session_messages ADD COLUMN IF NOT EXISTS kind        TEXT NOT NULL DEFAULT 'fyi';
ALTER TABLE session_messages ADD COLUMN IF NOT EXISTS topic       TEXT;
ALTER TABLE session_messages ADD COLUMN IF NOT EXISTS thread_id   TEXT;
ALTER TABLE session_messages ADD COLUMN IF NOT EXISTS answered_at BIGINT;
ALTER TABLE session_messages ADD COLUMN IF NOT EXISTS answered_by TEXT;
CREATE INDEX IF NOT EXISTS idx_session_messages_open ON session_messages(tenant, owner_sub, kind, answered_at);
CREATE INDEX IF NOT EXISTS idx_session_messages_thread ON session_messages(tenant, thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_session_messages_to ON session_messages(tenant, to_session, created_at);
CREATE INDEX IF NOT EXISTS idx_session_messages_from ON session_messages(tenant, from_session, created_at);

-- ── Row-Level Security: the wall between tenants ─────────────────────────
-- Every tenant-bearing table is force-RLS'd and isolated by the per-transaction
-- 'app.tenant' GUC the drivers set (see pg-pool.ts tenantQuery). A non-superuser
-- DATABASE_URL role is required in multi-tenant cloud mode for FORCE RLS to
-- bind; self-host pins tenant='default' (and a superuser DSN simply bypasses,
-- which is harmless for a single tenant). memory_vectors is handled in vector.ts.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'memory_metadata','memory_links','content_cache','kv_store','memory_chunks',
    'secret_findings','secret_rules','secret_dismissals','alerted_secrets','session_metadata',
    'summary_errors','compute_cache','session_outcome_cache','kg_entities','kg_triples',
    'wal_log','diary_entries','sync_intents','raw_sessions',
    'code_projects','code_findings','code_hotspots','code_actions',
    'client_events','device_state','team_tasks','team_task_comments','live_sessions','session_messages',
    'team_installs','vault_uploads','toolkit_presence','toolkit_items','token_usage','token_usage_sessions',
    'item_chunks','chunk_totals','item_totals'
  ] LOOP
    -- IDEMPOTENT: only configure a table that isn't already locked down. The
    -- ALTER/DROP/CREATE POLICY statements each take an ACCESS EXCLUSIVE lock on
    -- the table; re-running them on every boot re-locks HOT tables (e.g.
    -- session_metadata), which during a rollout deadlocks against sync ingest +
    -- the old workers' long transactions → lock_timeout → crash-on-boot. Skipping
    -- already-configured tables means steady-state boots take NO locks; only a
    -- brand-new table is ever touched, and it has no contention.
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
      EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
      EXECUTE format($p$
        CREATE POLICY tenant_isolation ON %I
          USING (tenant = current_setting('app.tenant', true))
          WITH CHECK (tenant = current_setting('app.tenant', true))
      $p$, t);
    END IF;
  END LOOP;
END $$;

-- The record counts of every tenant in one statement, for the operator page.
-- The policies above read app.tenant, so the function sets it for one tenant
-- after the other. One transaction for each tenant from the server took 492
-- statements and 442 ms with 122 tenants. The setting ends with the
-- transaction of the caller.
CREATE OR REPLACE FUNCTION tenant_footprints()
RETURNS TABLE (slug TEXT, sessions BIGINT, chunks BIGINT, raw BIGINT, findings BIGINT, verified BIGINT)
LANGUAGE plpgsql AS $$
BEGIN
  FOR slug IN SELECT t.tenant FROM tenants t ORDER BY t.tenant LOOP
    PERFORM set_config('app.tenant', slug, true);
    SELECT coalesce(sum(i.items), 0) INTO sessions FROM item_totals i WHERE i.tenant = slug AND i.source_type = 'session';
    SELECT coalesce(sum(c.chunks), 0) INTO chunks FROM chunk_totals c WHERE c.tenant = slug;
    SELECT count(*) INTO raw FROM raw_sessions r WHERE r.tenant = slug;
    SELECT count(*), count(*) FILTER (WHERE f.verified = 1) INTO findings, verified FROM secret_findings f WHERE f.tenant = slug;
    RETURN NEXT;
  END LOOP;
END $$;

-- What people actually said.
--
-- Enquiries and feedback were emailed and never stored. An inbox is not a
-- record: it cannot be counted, it cannot be joined to a signup, and the one
-- thing a founder most needs to reread -- somebody explaining why they did not
-- get it -- ends up in a thread nobody can find six weeks later.
--
-- WRITTEN BEFORE THE MAIL IS SENT, deliberately. If the mailer is down or
-- misconfigured, the message is still kept: a dropped enquiry is worse than an
-- honest error, because the sender walks away believing they contacted you.
--
-- The source column separates where it came from: the pricing form, or the CLI's own
-- feedback command from a terminal. Those are different populations. A
-- website enquiry is usually a lead; a CLI message is usually a user who is
-- stuck, and the second kind is the one that predicts churn.
--
-- NOT RLS-WALLED and no tenant column: most of this arrives from people who have
-- no account, which is exactly the population worth hearing from.
CREATE TABLE IF NOT EXISTS feedback (
  id         BIGSERIAL PRIMARY KEY,
  created_at BIGINT NOT NULL,
  source     TEXT   NOT NULL,          -- 'contact' | 'cli'
  topic      TEXT,
  email      TEXT,
  company    TEXT,
  message    TEXT   NOT NULL,
  -- Set only when the sender was logged in. Anonymous is the normal case.
  tenant     TEXT,
  cli_version TEXT,
  os          TEXT,
  -- Whether the notification email went out. A row with mailed = false is one
  -- somebody has to go and read, because nothing told them about it.
  mailed     BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS feedback_created ON feedback (created_at DESC);

-- ── Operator read access for the cockpit ─────────────────────────────────
-- A cross-tenant SELECT on client_events, and ONLY on client_events.
--
-- WHY IT IS NEEDED. client_events is the CLI and MCP reporting their own
-- breakage — crashes, tool errors, breaker trips. Reading it is how an operator
-- learns a customer's install is failing, and that question is portfolio-wide by
-- nature: "which versions are crashing" cannot be asked one tenant at a time.
--
-- WHY IT FAILED SILENTLY WITHOUT THIS. The dashboard read the table as a role
-- with no app.tenant set. current_setting returns EMPTY STRING, no row matches
-- it, and the query returns zero rows — not an error. 3,491 rows were invisible
-- and the page showed a confident, empty table. Fail-closed RLS and "there is
-- nothing wrong" are indistinguishable from the outside, which is exactly the
-- failure this table exists to prevent.
--
-- WHY IT IS SAFE. SELECT only, one named role, one table. The role owns nothing
-- and cannot write here. It deliberately does NOT get BYPASSRLS: that would open
-- every table in the database to answer a question about one of them.
--
-- Guarded on the role existing so a self-host database, which has no operator
-- dashboard, is unaffected.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cockpit')
     AND NOT EXISTS (SELECT 1 FROM pg_policies
                      WHERE tablename = 'client_events' AND policyname = 'cockpit_read_all') THEN
    EXECUTE 'CREATE POLICY cockpit_read_all ON client_events FOR SELECT TO cockpit USING (true)';
  END IF;
END $$;

-- ── The copy of client_events ────────────────────────────────────────────
-- The copy to ClickHouse
-- (server/src/services/client-events-copy.ts) reads the rows of all workspaces,
-- also those of a workspace that was deleted. This policy permits that read in a
-- transaction that sets app.copy_client_events, and it permits no write.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'client_events' AND policyname = 'tenant_isolation')
     AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'client_events' AND policyname = 'copy_read_all') THEN
    EXECUTE $p$CREATE POLICY copy_read_all ON client_events FOR SELECT
               USING (current_setting('app.copy_client_events', true) = 'on')$p$;
  END IF;
END $$;

-- tenants is control-plane (identity-to-tenant mapping, queried BEFORE any
-- tenant context exists), so it must NOT be RLS-walled. Earlier versions
-- included it in the loop above — undo that on upgraded databases.
DROP POLICY IF EXISTS tenant_isolation ON tenants;
ALTER TABLE tenants NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tenants DISABLE ROW LEVEL SECURITY;

-- ── Per-project team visibility (RLS, RESTRICTIVE, SELECT-only) ──────────
-- The member boundary WITHIN a team (=tenant): a viewer sees a row only if it
-- is their own, shared into the team, or legacy (NULL author). Enforced in the
-- DB with a RESTRICTIVE policy (which ANDs with the permissive tenant_isolation
-- policy), FOR SELECT only so writes + background workers are untouched.
--
-- memory_metadata is the SINGLE source of truth; every child table inherits its
-- visibility via EXISTS to its parent memory_metadata row — so no read path
-- (search, vector, secrets, KG, caches, raw SQL, or anything written later) can
-- bypass the boundary. The per-request app.viewer GUC is set by the pool
-- wrapper (pg-pool.ts setScopeGucs); UNSET (worker/CLI/solo) short-circuits to
-- "see all" via the IS NULL guard, so single-tenant/self-host is unchanged.
-- team_project_shares is control-plane (no RLS), so the EXISTS to it never
-- recurses. Idempotent: only creates a policy that isn't already present.
DO $$
DECLARE t TEXT;
BEGIN
  -- memory_metadata — the source of truth (self-referential: own / shared / legacy).
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='memory_metadata' AND policyname='author_visibility') THEN
    CREATE POLICY author_visibility ON memory_metadata AS RESTRICTIVE FOR SELECT USING (
      current_setting('app.viewer', true) = '*'
      OR memory_metadata.author_sub IS NULL
      OR memory_metadata.author_sub = current_setting('app.viewer', true)
      OR EXISTS (SELECT 1 FROM team_project_shares s
                 WHERE s.team_slug = memory_metadata.tenant
                   AND s.owner_sub = memory_metadata.author_sub
                   AND s.project_id = memory_metadata.project_id)
    );
  END IF;

  -- toolkit_items — the rule of the item that the row describes.
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='toolkit_items' AND policyname='author_visibility') THEN
    CREATE POLICY author_visibility ON toolkit_items AS RESTRICTIVE FOR SELECT USING (
      current_setting('app.viewer', true) = '*'
      OR toolkit_items.author_sub IS NULL
      OR toolkit_items.author_sub = current_setting('app.viewer', true)
      OR EXISTS (SELECT 1 FROM team_project_shares s
                 WHERE s.team_slug = toolkit_items.tenant
                   AND s.owner_sub = toolkit_items.author_sub
                   AND s.project_id = toolkit_items.project_id)
    );
  END IF;

  -- chunk_totals — the rule of the items that the row counts.
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='chunk_totals' AND policyname='author_visibility') THEN
    CREATE POLICY author_visibility ON chunk_totals AS RESTRICTIVE FOR SELECT USING (
      current_setting('app.viewer', true) = '*'
      OR chunk_totals.author_sub IS NULL
      OR chunk_totals.author_sub = current_setting('app.viewer', true)
      OR EXISTS (SELECT 1 FROM team_project_shares s
                 WHERE s.team_slug = chunk_totals.tenant
                   AND s.owner_sub = chunk_totals.author_sub
                   AND s.project_id = chunk_totals.project_id)
    );
  END IF;

  -- item_totals — the rule of the items that the row counts.
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='item_totals' AND policyname='author_visibility') THEN
    CREATE POLICY author_visibility ON item_totals AS RESTRICTIVE FOR SELECT USING (
      current_setting('app.viewer', true) = '*'
      OR item_totals.author_sub IS NULL
      OR item_totals.author_sub = current_setting('app.viewer', true)
      OR EXISTS (SELECT 1 FROM team_project_shares s
                 WHERE s.team_slug = item_totals.tenant
                   AND s.owner_sub = item_totals.author_sub
                   AND s.project_id = item_totals.project_id)
    );
  END IF;

  -- token_usage — a member sees the token use of their own devices.
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='token_usage' AND policyname='author_visibility') THEN
    CREATE POLICY author_visibility ON token_usage AS RESTRICTIVE FOR SELECT USING (
      current_setting('app.viewer', true) = '*'
      OR token_usage.author_sub = ''
      OR token_usage.author_sub = current_setting('app.viewer', true)
    );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='token_usage_sessions' AND policyname='author_visibility') THEN
    CREATE POLICY author_visibility ON token_usage_sessions AS RESTRICTIVE FOR SELECT USING (
      current_setting('app.viewer', true) = '*'
      OR token_usage_sessions.author_sub = ''
      OR token_usage_sessions.author_sub = current_setting('app.viewer', true)
    );
  END IF;

  -- memory_chunks — item-keyed (join on item_id, source_type). A member sees
  -- the chunks that they wrote, and the write guard below lets nobody write a
  -- chunk for another member. The author is on the row, so an own chunk needs no
  -- look at its parent. A search in 40,000 chunks looked for each parent and
  -- read 96,323 blocks.
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='memory_chunks' AND policyname='author_visibility' AND qual LIKE '%author_sub%') THEN
    DROP POLICY IF EXISTS author_visibility ON memory_chunks;
    CREATE POLICY author_visibility ON memory_chunks AS RESTRICTIVE FOR SELECT USING (
      current_setting('app.viewer', true) = '*'
      OR memory_chunks.author_sub = current_setting('app.viewer', true)
      OR EXISTS (SELECT 1 FROM memory_metadata m
                 WHERE m.tenant = memory_chunks.tenant AND m.id = memory_chunks.item_id AND m.source_type = memory_chunks.source_type)
    );
  END IF;

  -- content_cache — item-keyed, but its item column is id (PK: tenant,id,source_type).
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='content_cache' AND policyname='author_visibility') THEN
    CREATE POLICY author_visibility ON content_cache AS RESTRICTIVE FOR SELECT USING (
      current_setting('app.viewer', true) = '*'
      OR EXISTS (SELECT 1 FROM memory_metadata m
                 WHERE m.tenant = content_cache.tenant AND m.id = content_cache.id AND m.source_type = content_cache.source_type)
    );
  END IF;

  -- session-keyed children with NO author column: visible iff the session is.
  -- Their WRITES are elevated (runUnrestricted) because a child is legitimately
  -- written before its parent — see putRawSession / setCompute / OutcomeCache.put.
  FOREACH t IN ARRAY ARRAY['session_outcome_cache','compute_cache','raw_sessions'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename=t AND policyname='author_visibility') THEN
      EXECUTE format($p$
        CREATE POLICY author_visibility ON %1$I AS RESTRICTIVE FOR SELECT USING (
          current_setting('app.viewer', true) = '*'
          OR EXISTS (SELECT 1 FROM memory_metadata m
                     WHERE m.tenant = %1$I.tenant AND m.id = %1$I.session_id AND m.source_type='session')
        )$p$, t);
    END IF;
  END LOOP;

  -- ── session-keyed children that DO carry an author, and why they differ ──
  --
  -- secret_findings and session_metadata were gated purely on the parent
  -- session, exactly like the three above — and PostgreSQL applies a SELECT
  -- policy USING as the WITH CHECK of an INSERT .. ON CONFLICT, so writing
  -- one before its parent fails with 42501 and 500s the whole ingest request.
  -- Reproduced directly against a non-superuser role:
  --
  --   ERROR: new row violates row-level security policy "author_visibility"
  --          for table "session_metadata"
  --
  -- The other three are fixed by elevating the write. These two CANNOT be:
  -- they carry an author-write-guard (below), and elevating to the '*' viewer
  -- would bypass it, letting one member overwrite another's row.
  --
  -- So they get the escape that already makes diary_entries and kg_triples
  -- immune to this: YOUR OWN ROW IS VISIBLE TO YOU. That is not a widening —
  -- the write-guard means a named member can only ever write rows they author,
  -- and they can already see their own sessions; it only removes the transient
  -- window where a row you just wrote is invisible because its parent has not
  -- landed yet. A different member still sees nothing: their sub does not match
  -- and the parent is not visible to them either.
  --
  -- DROP-then-CREATE, not IF NOT EXISTS: every other policy here is created only
  -- when absent, which means a definition change never reaches a database that
  -- already has the old one. That is why this had to be found in production
  -- rather than at deploy time, and it is exactly the shape of the code_*
  -- DROP block below.
  FOREACH t IN ARRAY ARRAY['secret_findings','session_metadata'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS author_visibility ON %I', t);
    EXECUTE format($p$
      CREATE POLICY author_visibility ON %1$I AS RESTRICTIVE FOR SELECT USING (
        current_setting('app.viewer', true) = '*'
        OR %1$I.author_sub IS NULL
        OR %1$I.author_sub = current_setting('app.viewer', true)
        OR EXISTS (SELECT 1 FROM memory_metadata m
                   WHERE m.tenant = %1$I.tenant AND m.id = %1$I.session_id AND m.source_type='session')
      )$p$, t);
  END LOOP;

  -- project-keyed children (code intel): visible iff the viewer sees any item in the project.
  --
  -- The subquery names no column of the outer row, so a statement runs it one
  -- time and looks up each row in a hash. The EXISTS of the earlier policy ran
  -- for each row: a list of 10,000 findings read 40,238 blocks in 124 ms.
  -- It takes the next visible project from the index (tenant, project_id, …)
  -- until there is no more, so it costs one index probe for each project. The
  -- policies of memory_metadata hold in it as in every other read.
  --
  -- A database with the earlier policy gets this one, and a table that has it
  -- already takes no lock.
  FOREACH t IN ARRAY ARRAY['code_projects','code_findings','code_hotspots','code_actions'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename=t AND policyname='author_visibility' AND qual LIKE '%RECURSIVE%') THEN
      EXECUTE format('DROP POLICY IF EXISTS author_visibility ON %I', t);
      EXECUTE format($p$
        CREATE POLICY author_visibility ON %1$I AS RESTRICTIVE FOR SELECT USING (
          current_setting('app.viewer', true) = '*'
          OR project_id IN (
            WITH RECURSIVE visible(project) AS (
              (SELECT m.project_id FROM memory_metadata m
               WHERE m.tenant = current_setting('app.tenant', true)
               ORDER BY m.project_id LIMIT 1)
              UNION ALL
              SELECT (SELECT m.project_id FROM memory_metadata m
                      WHERE m.tenant = current_setting('app.tenant', true) AND m.project_id > v.project
                      ORDER BY m.project_id LIMIT 1)
              FROM visible v WHERE v.project IS NOT NULL
            )
            SELECT project FROM visible WHERE project IS NOT NULL
          )
        )$p$, t);
    END IF;
  END LOOP;

  -- kg_triples — a fact is visible if it's your own, legacy (NULL author), or
  -- extracted from a session you can see. An UNSOURCED fact is gated on author
  -- (NOT blanket-visible): recall_kg_add without a source must stay private to
  -- its author, else every member's ad-hoc facts leak to the team.
  --
  -- DECISIONS ARE THE EXCEPTION, and they are the exception by definition. A
  -- decision is the rule the whole team is held to — the register exists so
  -- nobody has to ask a teammate what was settled. Under the author gate, a
  -- decision recorded in the dashboard had no session to share it, so it stayed
  -- private to whoever typed it and the team silently got two different answers
  -- from one register. Measured on the production graph: 5 of 21 live decisions
  -- were readable by their author alone, one of them the decision about team
  -- visibility itself.
  --
  -- So these four predicates are tenant-wide. author_sub stays on the row and
  -- becomes a byline: it says who decided, and no longer decides who may read.
  -- The predicate "chose" is NOT in the list: those are extraction guesses from
  -- one person's transcripts, not anything a team agreed.
  --
  -- DROP-then-CREATE, not IF NOT EXISTS: a definition change never reaches a
  -- database that already has the old policy. Same lesson as secret_findings
  -- above, which had to be found in production.
  DROP POLICY IF EXISTS author_visibility ON kg_triples;
  CREATE POLICY author_visibility ON kg_triples AS RESTRICTIVE FOR SELECT USING (
    current_setting('app.viewer', true) = '*'
    OR kg_triples.predicate IN ('decided', 'because', 'rejected', 'chosen_over')
    OR kg_triples.author_sub IS NULL
    OR kg_triples.author_sub = current_setting('app.viewer', true)
    OR (COALESCE(kg_triples.source_session,'') <> '' AND EXISTS (SELECT 1 FROM memory_metadata m
          WHERE m.tenant = kg_triples.tenant AND m.id = kg_triples.source_session AND m.source_type='session'))
  );

  -- diary_entries — same: own / legacy / from-a-visible-session. Unlinked
  -- entries are gated on author, not blanket-visible.
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='diary_entries' AND policyname='author_visibility') THEN
    CREATE POLICY author_visibility ON diary_entries AS RESTRICTIVE FOR SELECT USING (
      current_setting('app.viewer', true) = '*'
      OR diary_entries.author_sub IS NULL
      OR diary_entries.author_sub = current_setting('app.viewer', true)
      OR (COALESCE(diary_entries.session_id,'') <> '' AND EXISTS (SELECT 1 FROM memory_metadata m
            WHERE m.tenant = diary_entries.tenant AND m.id = diary_entries.session_id AND m.source_type='session'))
    );
  END IF;

  -- memory_links — relationship edges. A link is visible only when BOTH of its
  -- endpoints are visible to the viewer; otherwise the edge leaks the existence
  -- of a hidden (unshared teammate) item and how it relates to yours. The two
  -- EXISTS subqueries are themselves RLS-filtered by memory_metadata's
  -- author_visibility, so a hidden endpoint → no row → link hidden.
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='memory_links' AND policyname='author_visibility') THEN
    CREATE POLICY author_visibility ON memory_links AS RESTRICTIVE FOR SELECT USING (
      current_setting('app.viewer', true) = '*'
      OR (
        EXISTS (SELECT 1 FROM memory_metadata m
                WHERE m.tenant = memory_links.tenant AND m.id = memory_links.source_id AND m.source_type = memory_links.source_type)
        AND EXISTS (SELECT 1 FROM memory_metadata m
                WHERE m.tenant = memory_links.tenant AND m.id = memory_links.target_id AND m.source_type = memory_links.target_type)
      )
    );
  END IF;

  -- kg_entities — entity nodes are SHARED tenant vocabulary (Postgres, React, a
  -- person's name), keyed by a name-derived id and upserted (ON CONFLICT) by any
  -- member who mentions them. A RESTRICTIVE author_visibility SELECT policy here
  -- is INCOMPATIBLE with those writes: ON CONFLICT (DO UPDATE *and* DO NOTHING)
  -- conflict-checks the existing row against the SELECT policy, so a named member
  -- re-adding a shared entity created by the worker/another member (which they
  -- can't yet see) fail-closes their ENTIRE sync — and entity extraction runs on
  -- every sync. So kg_entities is gated by tenant_isolation only; the sensitive
  -- layer — the FACTS (kg_triples: who-asserted-what) — keeps its own
  -- author_visibility, and memory_links stays gated too. Only bare entity NAMES
  -- are visible within a team. Drop the gate on any DB where an earlier build
  -- created it (idempotent).
  DROP POLICY IF EXISTS author_visibility ON kg_entities;
END $$;

-- ── Author-safe writes (RLS, RESTRICTIVE, per write command) ─────────────
-- Multi-tenant integrity within a team: a NAMED member (app.viewer = their
-- Keycloak sub) may only INSERT/UPDATE/DELETE rows they author. They can NEVER
-- overwrite or delete another member's row, nor write a row attributed to
-- someone else. Worker/CLI ('*') and self-host single-user ('') are
-- unrestricted (they also write NULL-author rows). Legacy NULL-author rows may
-- be CLAIMED (updated to self) by a member — safe because session ids are unique
-- per user, so a member only ever collides with their own rows; the guard still
-- blocks touching another *named* author's row. Pairs with the reverse-COALESCE
-- in setItem/addChunksFTS (existing author preserved on conflict, never flipped).
-- This closes the attribution-flip corruption class. RESTRICTIVE → ANDs with
-- tenant_isolation. Idempotent: only creates policies not already present.
DO $$
DECLARE t TEXT;
BEGIN
  -- NOTE: code_* (code_projects/findings/hotspots/actions) are deliberately NOT
  -- here — they are PROJECT-scoped shared team data (PK = tenant,project_id: one
  -- row per project, written by ANY member who indexes it). An author-write-guard
  -- is the wrong model for them: it lets the first indexer "own" the row and
  -- fail-closes every other member's ON CONFLICT re-index. They remain walled by
  -- tenant_isolation + author_visibility (project visibility inherited from
  -- memory_metadata). See the DROP block below that removes the guard on upgraded
  -- DBs where an earlier build created it.
  FOREACH t IN ARRAY ARRAY[
    'memory_metadata','memory_chunks','session_metadata','secret_findings',
    'kg_triples','diary_entries'
  ] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename=t AND policyname='author_write_insert') THEN
      -- INSERT: the new row must be authored by the writer (or unrestricted ctx).
      EXECUTE format($p$
        CREATE POLICY author_write_insert ON %1$I AS RESTRICTIVE FOR INSERT WITH CHECK (
          current_setting('app.viewer', true) = '*'
          OR current_setting('app.viewer', true) = ''
          OR %1$I.author_sub = current_setting('app.viewer', true)
        )$p$, t);
      -- UPDATE: may target own rows or claim a legacy NULL row; result must be
      -- authored by the writer. A different named author's row is invisible here
      -- (USING false) → an ON CONFLICT DO UPDATE against it fails closed.
      EXECUTE format($p$
        CREATE POLICY author_write_update ON %1$I AS RESTRICTIVE FOR UPDATE
          USING (
            current_setting('app.viewer', true) IN ('*','')
            OR %1$I.author_sub = current_setting('app.viewer', true)
            OR %1$I.author_sub IS NULL
          )
          WITH CHECK (
            current_setting('app.viewer', true) = '*'
            OR current_setting('app.viewer', true) = ''
            OR %1$I.author_sub = current_setting('app.viewer', true)
          )$p$, t);
      -- DELETE: own rows or legacy NULL only; never another member's.
      EXECUTE format($p$
        CREATE POLICY author_write_delete ON %1$I AS RESTRICTIVE FOR DELETE
          USING (
            current_setting('app.viewer', true) IN ('*','')
            OR %1$I.author_sub = current_setting('app.viewer', true)
            OR %1$I.author_sub IS NULL
          )$p$, t);
    END IF;
  END LOOP;
END $$;

-- Remove the author-write-guard from code intel on any DB where an earlier build
-- created it. code_* is project-scoped shared team data (see the note above); the
-- guard blocked a second member from re-indexing a shared project (their ON
-- CONFLICT upsert hit the first indexer's author_sub and fail-closed). Dropping
-- it changes nothing about who can SEE these rows — author_visibility (which
-- inherits project visibility from memory_metadata) and tenant_isolation stay.
-- Idempotent, mirrors the tenants NO-FORCE precedent above.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['code_projects','code_findings','code_hotspots','code_actions'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS author_write_insert ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS author_write_update ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS author_write_delete ON %I', t);
  END LOOP;
END $$;

-- The hash of the schema text last applied here. ensurePgSchema reads it and
-- runs none of the statements above when it matches, so a boot with no schema
-- change takes no lock on a table that serves traffic. One row, no tenant.
CREATE TABLE IF NOT EXISTS schema_bootstrap (
  id          SMALLINT PRIMARY KEY CHECK (id = 1),
  schema_hash TEXT NOT NULL,
  applied_at  TIMESTAMPTZ NOT NULL
);
-- The daily compare of the kept sums (dailyTotalsCheck in packages/server/src/routes/metrics.ts): the time when a pod
-- started the last one, and the number of the wrong sums that it found.
ALTER TABLE schema_bootstrap ADD COLUMN IF NOT EXISTS totals_checked_at TIMESTAMPTZ;
ALTER TABLE schema_bootstrap ADD COLUMN IF NOT EXISTS totals_wrong INTEGER;

-- The class of the data of each table, for the check data-policy.
${tableCommentsSql(STORE_TABLE_CLASSES)}
`;
