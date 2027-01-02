/**
 * Shared Postgres pool helper for all Pg* drivers.
 *
 * Two SEPARATE concerns, deliberately decoupled:
 *   1. `openPgPool(url)` — open (and cache) a connection pool. PURE: it creates
 *      the pool with the registered client (clients.ts), and runs NO DDL. Safe against ANY
 *      database role, including a read-only replica.
 *   2. `ensurePgSchema(url)` — run the idempotent schema bootstrap. A WRITE
 *      operation, so it must only ever target the PRIMARY. Memoized per URL.
 *
 * They were once one function (the pool-open ran `PG_SCHEMA`), which was fine
 * while exactly one writable pool existed. The moment a second pool was opened
 * against the read-only replica (DATABASE_URL_RO) it inherited the hidden
 * "every pool may run DDL" assumption and the replica rejected the CREATE TABLE
 * — taking down every read AND every write (createStore() threw at init). Split
 * so opening a pool can never imply writing to the database.
 *
 * Pools are cached per connection URL: stores are created per request (and
 * per MCP tool call), so without the cache every createStore() opened a new
 * Pool — connection churn that exhausts pg max_connections under any real
 * traffic. The cached pool is shared; drivers must NOT end() it (their close()
 * is a no-op for pooled pg connections — see closePgPools for process shutdown).
 */
import { EMBEDDABLE_CHUNK_INDEX_PREDICATE } from './embed-policy.js';
import { createHash } from 'node:crypto';
import { currentViewer } from './tenant-context.js';
import { pgPoolBuilder } from './clients.js';

const POOLS = new Map<string, Promise<any>>();
const SCHEMA_READY = new Map<string, Promise<void>>();

/**
 * Set the per-transaction scope GUCs on a checked-out client: always
 * `app.tenant` (the RLS tenant wall), and — for an authenticated request only —
 * `app.viewer` (per-project team visibility). Both are LOCAL (txn-scoped), so
 * they reset at COMMIT/ROLLBACK and never leak across pooled checkouts. A
 * background worker / CLI (no ambient author context) leaves `app.viewer` unset,
 * and the RLS policy's `IS NULL` short-circuit lets it read the whole tenant.
 * See currentViewer() for the tri-state rationale.
 */
async function setScopeGucs(c: any, tenant: string): Promise<void> {
  // ALWAYS set app.viewer to a well-defined value — never rely on "unset". A
  // custom GUC reverts to EMPTY STRING (not NULL) on a pooled connection once
  // it's been set even once, so an `IS NULL` short-circuit is unreliable across
  // checkouts. The '*' sentinel means "no author context → a worker/CLI → see
  // the whole tenant"; a real request sets the viewer's sub (or '' for a
  // null-sub self-host request, which then sees only NULL-author rows).
  const viewer = viewerGuc();
  // One statement for all: each transaction pays this round trip.
  // The planner adds the cost of the row policy for each row, also where the policy never looks at the parent. A short read
  // then passes jit_above_cost, and Postgres compiles it: 45 of the 68 ms of a search in 300,000 chunks (#95).
  await c.query("SELECT set_config('app.tenant', $1, true), set_config('app.viewer', $2, true), set_config('jit', 'off', true)", [tenant, viewer]);
  viewerOf.set(c, viewer);
}

/** The `app.viewer` value for the current author context: '*' with no author
 *  (worker, CLI, runUnrestricted), '' for an author with no sub, else the sub. */
export function viewerGuc(): string {
  const viewer = currentViewer();
  return viewer === undefined ? '*' : (viewer ?? '');
}

/** The `app.viewer` each client's open transaction holds now. */
const viewerOf = new WeakMap<object, string>();

/**
 * Run `fn` on an OPEN transaction's client with `app.viewer` matching the
 * CURRENT author context, then put back the value the client held before.
 *
 * The GUC is transaction-local, so an open transaction keeps the viewer it was
 * opened with. runUnrestricted() changes only the async context that a NEW
 * transaction reads, and inside an open one it did nothing: the ingest
 * transaction wrote its links under the member's viewer and every sync failed
 * the RESTRICTIVE author_visibility policy.
 *
 * A nested call under the same context is a no-op, so an elevated section that
 * calls another store method stays elevated to its end.
 *
 * The restore runs only when `fn` succeeds. After a failure the transaction is
 * aborted, every statement on it fails, and a restore would replace the real
 * error with 25P02.
 */
export async function withViewerOn<T>(client: any, fn: () => Promise<T>): Promise<T> {
  const want = viewerGuc();
  const prev = viewerOf.get(client);
  if (prev === undefined || prev === want) return fn();
  await client.query("SELECT set_config('app.viewer', $1, true)", [want]);
  viewerOf.set(client, want);
  const r = await fn();
  await client.query("SELECT set_config('app.viewer', $1, true)", [prev]);
  viewerOf.set(client, prev);
  return r;
}

/** Open (and cache) a connection pool. Pure — NO schema/DDL side effect, so it
 *  is safe against a read-only replica. Callers that need tables to exist must
 *  separately call `ensurePgSchema(primaryUrl)` (never against a replica). */
export async function openPgPool(databaseUrl?: string): Promise<any> {
  const url = databaseUrl || process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;
  if (!url) throw new Error('Postgres: no DATABASE_URL configured');
  let pooled = POOLS.get(url);
  if (!pooled) {
    pooled = (async () => {
      // Pool size: the per-process concurrency ceiling against Postgres. 8 was
      // far too small (a single 1500-query ingest could pin most of it). Bump
      // to 20 (env-tunable). Keep replicas × PG_POOL_MAX comfortably under the
      // server's max_connections (~100) — past that is where a pooler/PgBouncer
      // earns its place.
      const poolMax = Math.max(2, Number(process.env.PG_POOL_MAX) || 20);
      return pgPoolBuilder()(url, { max: poolMax });
    })();
    POOLS.set(url, pooled);
    // A failed open (bad URL) must not poison the cache forever.
    pooled.catch(() => POOLS.delete(url));
  }
  return pooled;
}

/**
 * Open (and cache) the READ pool → the read-only replica via PgBouncer
 * (`DATABASE_URL_RO`, the `-pooler-ro` service). Use this for pure, lag-tolerant
 * SELECTs (search, analytics, monitoring, list/view reads) to offload the
 * primary. NEVER use it for writes, read-after-write, or `SKIP LOCKED` claims —
 * the replica is read-only and lags the primary by streaming-replication delay.
 *
 * Falls back to the primary (`openPgPool`) when no RO DSN is set (local,
 * self-host, tests, or a single-DB deployment) so callers can ALWAYS route reads
 * here without branching — behaviour is identical when there's no replica.
 */
export async function openPgPoolRo(): Promise<any> {
  const roUrl = process.env.DATABASE_URL_RO || process.env.CHAT_RECALL_DATABASE_URL_RO;
  const primary = process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;
  // No RO DSN, or it's literally the primary ⇒ just use the primary pool.
  if (!roUrl || roUrl === primary) return openPgPool(primary);
  const pool = await openPgPool(roUrl);
  if (!primaryOf.has(pool)) {
    primaryOf.set(pool, () => openPgPool(primary));
    const query = pool.query.bind(pool);
    pool.query = (...args: unknown[]) => readOnReplica(() => query(...args), async () => (await openPgPool(primary)).query(...args));
  }
  return pool;
}

/** The primary behind each replica pool, for a read that the replica cancels. */
const primaryOf = new WeakMap<object, () => Promise<any>>();

/**
 * True when a replica cancelled the read: it replays a change of the rows or of the table that the read uses. Two
 * transactions in conflict have the same SQLSTATE and another message.
 */
export function isReplicaCancel(e: unknown): boolean {
  const err = e as { code?: unknown; message?: unknown } | null | undefined;
  return err?.code === '40001' && String(err.message).includes('conflict with recovery');
}

/**
 * A read that the replica cancels runs once more on the replica, and then on the primary, which replays nothing. A replica
 * that is late cancels each read in conflict at once, so the second attempt can fail too.
 */
async function readOnReplica<T>(replica: () => Promise<T>, primary: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await replica();
    } catch (e) {
      if (!isReplicaCancel(e)) throw e;
    }
  }
  return primary();
}

/**
 * Idempotently apply the schema to the PRIMARY database. Memoized per URL so
 * the DDL runs exactly once per process regardless of how many drivers ask for
 * it. NEVER call this against a read-only replica — its tables arrive via
 * streaming replication; issuing DDL there fails ("cannot execute CREATE TABLE
 * in a read-only transaction"). No URL configured (sqlite/local) ⇒ no-op.
 */
/** Arbitrary constant, shared by every replica: the schema-bootstrap mutex. */
const SCHEMA_LOCK_KEY = 8_246_113_001;
/** The concurrent-index mutex. Distinct from SCHEMA_LOCK_KEY: this one is held
 *  for the length of an index build, which outlasts the schema bootstrap. */
const INDEX_LOCK_KEY = 8_246_113_002;
/** How long to wait for another replica's bootstrap before applying anyway. */
const SCHEMA_LOCK_WAIT_MS = 60_000;
/** Attempts at the schema DDL before giving up. A lock conflict with live read
 *  traffic is transient by nature, so a few jittered retries clear it; failing
 *  after that still surfaces a real problem rather than hiding it. */
const SCHEMA_MAX_ATTEMPTS = 5;


/** Postgres SQLSTATEs worth another attempt: deadlock_detected and
 *  lock_not_available (what `lock_timeout` raises). Both mean "someone else
 *  held a conflicting lock", which is transient by definition. */
const RETRYABLE_LOCK_CODES = new Set(['40P01', '55P03']);

/**
 * The number at the end of a chunk id `<session>:sync:<n>`, or NULL for another id. The
 * index `idx_chunks_sync_cursor` holds this expression, so a query must use the same text.
 * 18 digits fit in a bigint: a longer number would fail the insert of its chunk.
 */
export const SYNC_CHUNK_NUMBER = `(substring(chunk_id FROM ':sync:([0-9]{1,18})$'))::bigint`;

/**
 * Indexes that are built OUTSIDE the schema string, with CREATE INDEX
 * CONCURRENTLY.
 *
 * PG_SCHEMA is one multi-statement string, which Postgres runs as a single
 * implicit transaction, and CREATE INDEX CONCURRENTLY is rejected inside a
 * transaction block. A plain CREATE INDEX would work there, and it holds a
 * SHARE lock on memory_chunks for the whole build, which blocks every sync
 * write for as long as the build runs.
 *
 * `drops` names indexes that this index makes redundant. They are dropped only
 * after the replacement reports indisvalid, so a failed build leaves the table
 * exactly as it was.
 *
 * `mergedByWorker` marks a GIN index whose pending list a worker merges each
 * minute (mergePendingSearchEntries). Its list limit is PENDING_LIST_KB.
 */
export const CONCURRENT_INDEXES: ReadonlyArray<{ name: string; create: string; drops: readonly string[]; mergedByWorker?: true }> = [
  {
    // Tenant belongs IN the index condition. gin(tsv) alone matched every
    // tenant's postings and applied `tenant = ...` afterwards as a heap filter,
    // so one tenant's search read every tenant's matching rows. Measured on
    // Postgres 18.4 over 1.25M chunks across 50 tenants, on the searchFTS query
    // shape (rank every match, then order and limit):
    //
    //   gin(tsv)          253.2 ms   283,862 blocks   297,185 rows discarded
    //   gin(tenant,tsv)    36.6 ms    59,922 blocks         0 rows discarded
    //
    // The index costs 1% more disk than the one it replaces (196 MB against
    // 194 MB on that corpus). Cost per search follows the tenant's own rows
    // rather than the whole corpus, which is what makes it hold at 1000
    // tenants.
    //
    // The time is in the index because a search ranks the newest matches only. Without it, the search read the row of
    // each match to find its time: one block for each match (#95).
    name: 'idx_chunks_tenant_tsv_time',
    create: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chunks_tenant_tsv_time ON memory_chunks USING GIN (tenant, tsv, mtime)',
    drops: ['idx_chunks_tsv', 'idx_chunks_tenant_tsv'],
    mergedByWorker: true,
  },
  {
    // The same fix for the typo path. searchFTS falls back to `tenant=$1 AND
    // $2 <% text` when keyword FTS finds nothing, and gin(text gin_trgm_ops)
    // matched trigrams across every tenant before the heap filter. Measured on
    // the same corpus, for the query 'postgress':
    //
    //   gin(text)          211.2 ms   5,004 blocks
    //   gin(tenant,text)    96.3 ms   1,352 blocks
    //
    // 594 MB against the 592 MB it replaces.
    name: 'idx_chunks_tenant_trgm',
    create: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chunks_tenant_trgm ON memory_chunks USING GIN (tenant, text gin_trgm_ops)',
    drops: ['idx_chunks_text_trgm'],
    mergedByWorker: true,
  },
  {
    // The embed worker and the pending-vectors metric both look for chunks that
    // the embed policy keeps and that have no vector. Without this index each
    // run reads all 275,470 chunks of the largest tenant from the heap and
    // discards 221,963 of them: 2.3 s per metric call and 9.2 s cold. The
    // index holds the 53,560 embeddable rows, and item_id and source_type are
    // included because the row-level-security filter reads them.
    name: 'idx_chunks_embeddable',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chunks_embeddable ON memory_chunks (tenant, chunk_id) INCLUDE (item_id, source_type) WHERE ${EMBEDDABLE_CHUNK_INDEX_PREDICATE}`,
    drops: [],
  },
  {
    // The titles of the sessions, for the search by name (searchFTS). The table has 1,716 wide
    // blocks for 16,317 titles, and the search read all of them: 43 to 410 ms on 2027-01-01.
    // author_sub is here because the row policy reads it.
    name: 'idx_session_titles',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_session_titles ON session_metadata (tenant, session_id) INCLUDE (user_title, tool_title, author_sub) WHERE user_title <> '' OR tool_title <> ''`,
    drops: [],
  },
  {
    // #10: the pending-vectors count and the embed worker claim both filter on
    // `has_vector = false`. This index holds only the embeddable chunks still
    // waiting for a vector, so the count is an index-only scan over a small
    // partial index instead of an anti-join over every chunk (661 ms). It
    // shrinks as the backfill drains, which is the state KEDA watches.
    //
    // #10 follow-up (v2): `trivial = false` keeps trivial-session chunks — which
    // will never be embedded — out of the scan. On the largest tenant 59,238 of
    // 62,333 entries were trivial, so the count read 95% dead rows. The old name
    // carried the old predicate, and CREATE INDEX ... IF NOT EXISTS cannot change
    // an existing index, so v2 is a new name and the old one is dropped once v2
    // is valid.
    name: 'idx_chunks_pending_vector_v2',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chunks_pending_vector_v2 ON memory_chunks (tenant, chunk_id) INCLUDE (item_id, source_type) WHERE has_vector = false AND trivial = false AND ${EMBEDDABLE_CHUNK_INDEX_PREDICATE}`,
    drops: ['idx_chunks_pending_vector'],
  },
  {
    // `name` of a `code_apply` intent is a JSON document with the content of a
    // file. idx_sync_intents_kind_name had it as a key, so an intent for a
    // CODE_TASKS.md of 200 tasks failed with "index row size 3200 exceeds
    // btree version 4 maximum 2704". Only the sweep reads by name, and the
    // name of its kind is a session id.
    name: 'idx_sync_intents_recheck',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sync_intents_recheck ON sync_intents (tenant, name, created_at) WHERE kind = 'recheck_session'`,
    drops: ['idx_sync_intents_kind_name'],
  },
  {
    // Each list of a source type orders by mtime and takes one page. With the
    // source type alone as the key, the first page of 10,000 sessions read and
    // sorted all 10,000 rows.
    // The count by source type (getStats) reads the whole range. The row policy reads the
    // author and the project, so they are in the index and the count needs no block of the
    // table. It read the table for each row before: 1.0 to 2.4 s in the three slowest
    // requests of GET /api/status/sync on 2026-12-31 (issue #121).
    name: 'idx_mm_source_items',
    create: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mm_source_items ON memory_metadata (tenant, source_type, mtime DESC) INCLUDE (author_sub, project_id)',
    drops: ['idx_mm_tenant_source', 'idx_mm_tenant_source_mtime'],
  },
  {
    // The list of projects (listProjectsSummary) counts the rows of each project and takes the path of the
    // newest one. The author is in the index for the row policy, and the path for the answer, so the read
    // needs no block of the table. With the first three columns alone, two statements read the table for
    // each row, and GET /api/projects/tree took 1.0 to 3.2 s while the disk was busy (issue #111).
    name: 'idx_mm_project_overview',
    create: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mm_project_overview ON memory_metadata (tenant, project_id, mtime DESC) INCLUDE (author_sub, project_path)',
    drops: ['idx_mm_tenant_projid', 'idx_mm_project_newest'],
  },
  {
    // The newest sessions of each project (codeProjectSignals) from the index alone: the author is in it for
    // the row policy. The table gave one block for each session, 13,000 blocks for 10,000 sessions.
    // The query repeats the condition on project_id, so the planner takes this index for that query only.
    name: 'idx_mm_project_sessions',
    create: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mm_project_sessions ON memory_metadata (tenant, project_id, mtime DESC, id, author_sub) WHERE source_type = \'session\' AND project_id <> \'\'',
    drops: [],
  },
  {
    // The list of sessions (querySessionIndex) counts all sessions of its filter. The filter reads the project and
    // the path, and the row policy reads the author, so the count needs no block of the table. It read one
    // block for each session before: 81 to 415 ms in the slow requests of 2026-12-31 (issue #118).
    name: 'idx_mm_session_feed',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mm_session_feed ON memory_metadata (tenant, mtime DESC) INCLUDE (id, author_sub, project_id, project_path) WHERE source_type = 'session'`,
    drops: [],
  },
  {
    // The count of the sessions of each project (sessionProjectCounts) for GET /api/status. The rows of one project
    // are together in this index, so the count needs no sort and no hash. The row policy reads the author and the
    // project, and they are keys, so equal entries share their space. For 10,000 sessions the count reads 12 blocks,
    // and it read 349 before. It took 78 to 1,573 ms on 2027-01-01 (issue #79).
    name: 'idx_mm_session_paths',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mm_session_paths ON memory_metadata (tenant, project_path, author_sub, project_id) WHERE source_type = 'session'`,
    drops: [],
  },
  {
    // The archive rows that hold no archive (listSessionsToSendAgain, issue #94). The index has only these
    // rows, so it is empty when each of them is repaired, and GET /api/status/sessions reads one block of it.
    name: 'idx_raw_sessions_no_archive',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_raw_sessions_no_archive ON raw_sessions (tenant, session_id) WHERE NOT (object_key <> '' OR gz IS NOT NULL)`,
    drops: [],
  },
  {
    // The status and the size of the change of each session on a page (PgOutcomeCache.badges). The table gave
    // one block for each session: 97 to 279 ms in the slow requests of 2026-12-31 (issue #118).
    name: 'idx_session_outcome_badge',
    create: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_session_outcome_badge ON session_outcome_cache (tenant, session_id) INCLUDE (status, file_count, lines_added, lines_removed, commits)',
    drops: [],
  },
  {
    // The search for the first part of a session id (expandSessionId) is a range in
    // byte order. text_ge and text_lt are leakproof, so the range is a condition of
    // the index under the row policy. The operators of text_pattern_ops are not
    // leakproof, so idx_mm_session_id_prefix gave every session of the account.
    name: 'idx_mm_session_id_c',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mm_session_id_c ON memory_metadata (tenant, id COLLATE "C") WHERE source_type = 'session'`,
    drops: [],
  },
  {
    // The board takes the first open actions of all projects by priority.
    name: 'idx_code_actions_rank',
    create: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_code_actions_rank ON code_actions (tenant, status, pri, updated_at DESC)',
    drops: [],
  },
  {
    // The list of the sessions with no conversation asks for each session if it
    // has one. The rows hold the conversations, and this index answers without them.
    name: 'idx_content_present',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_content_present ON content_cache (tenant, id, source_type) WHERE source_type = 'session' AND (content_json <> '' OR object_key <> '')`,
    drops: [],
  },
  {
    // An ingest commits a body in its row, and the body goes to object storage after the
    // commit. This index holds only the rows whose body is still to move.
    name: 'idx_content_to_move',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_content_to_move ON content_cache (tenant, id, source_type) WHERE object_key = '' AND content_bytes > 0`,
    drops: [],
  },
  {
    // The segments of a session are a range of ids in byte order; see tailOfSession.
    name: 'idx_content_tail_c',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_content_tail_c ON content_cache (tenant, id COLLATE "C") WHERE source_type = 'session_tail'`,
    drops: [],
  },
  {
    // An append continues the numbers of the search chunks of its session. Without this
    // index the last number read every chunk of the session: it was the slowest statement
    // of 24 of the 121 syncs above 400 ms on 2026-12-29, 0.37 s on average (issue #97).
    name: 'idx_chunks_sync_cursor',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chunks_sync_cursor ON memory_chunks (tenant, item_id, (${SYNC_CHUNK_NUMBER}) DESC NULLS LAST) WHERE source_type = 'session'`,
    drops: [],
  },
  {
    // A list of sessions counts the unread messages of each one, and a poll takes
    // them. A session keeps its delivered messages for 30 days, and the index on
    // the receiver alone read all of them: 1.2 s for the sessions of one inbox.
    name: 'idx_session_messages_unread',
    create: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_session_messages_unread ON session_messages (tenant, to_session, owner_sub, created_at) WHERE delivered_at IS NULL',
    drops: [],
  },
  {
    // The start of a session asks if a running session has its name. The table
    // keeps ended sessions, 9,900 rows on 2026-12-31, and the index on the owner gave
    // all rows of the owner: 0.03 to 0.27 s in five slow requests (issue #113).
    name: 'idx_live_sessions_label',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_live_sessions_label ON live_sessions (tenant, owner_sub, label) WHERE state <> 'ended'`,
    drops: [],
  },
  {
    // The first part of a session id is an address. The search is a range in byte
    // order; see resolveLiveSessions. It read every session of the owner before,
    // 0.2 to 0.45 s for an address that matches none (issue #113).
    name: 'idx_live_sessions_id_c',
    create: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_live_sessions_id_c ON live_sessions (tenant, owner_sub, session_id COLLATE "C")',
    drops: [],
  },
  {
    // The list of the sessions that a reboot stopped filters by stopped_at and
    // takes the newest by updated_at. The owner index gave every row of the owner:
    // 0.41 to 0.95 s in two slow traces of GET /api/live-sessions/ on 2027-01-01
    // (issue #128).
    name: 'idx_live_sessions_stopped',
    create: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_live_sessions_stopped ON live_sessions (tenant, owner_sub, stopped_at, updated_at DESC)',
    drops: [],
  },
  {
    // The list of the sessions that still run filters state <> 'ended' and takes
    // the newest by updated_at. The owner index gave every ended row of the owner:
    // 0.10 s in a slow trace of GET /api/live-sessions/ on 2027-01-01 (issue #128).
    name: 'idx_live_sessions_running',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_live_sessions_running ON live_sessions (tenant, owner_sub, updated_at DESC) WHERE state <> 'ended'`,
    drops: [],
  },
  {
    // The list of the open asks filters by kind and answered_at and takes the
    // newest by created_at and id. The open index gave all rows of the kind and
    // sorted them: 0.09 s in a slow trace of GET /api/live-sessions/ on 2027-01-01
    // (issue #128).
    name: 'idx_session_messages_asks',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_session_messages_asks ON session_messages (tenant, owner_sub, created_at DESC, id DESC) WHERE answered_at IS NULL AND kind IN ('ask', 'blocked')`,
    drops: [],
  },
  {
    // Each hook event of a session asks for the cards of that session.
    name: 'idx_team_tasks_session',
    create: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_team_tasks_session ON team_tasks (tenant, linked_session_id) WHERE linked_session_id IS NOT NULL',
    drops: [],
  },
  {
    // The timeline of the whole graph takes the first 100 facts by date.
    name: 'idx_kgt_valid_from',
    create: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_kgt_valid_from ON kg_triples (tenant, valid_from)',
    drops: [],
  },
  {
    // A question about an entity takes its newest facts. With the entity alone as
    // the key, one with 10,000 facts read and sorted all of them for the first 200.
    name: 'idx_kgt_subject_newest',
    create: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_kgt_subject_newest ON kg_triples (tenant, subject, valid_from DESC NULLS LAST)',
    drops: ['idx_kgt_subject'],
  },
  {
    name: 'idx_kgt_object_newest',
    create: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_kgt_object_newest ON kg_triples (tenant, object, valid_from DESC NULLS LAST)',
    drops: ['idx_kgt_object'],
  },
  {
    // The invitations of one team. The primary key is the hash of the token.
    name: 'idx_invites_team',
    create: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_invites_team ON invites (team_slug)',
    drops: [],
  },
  {
    // The change log of one workspace: its audit page, and its deletion. With no index by
    // workspace, both read the log of every workspace.
    name: 'idx_wal_log_tenant',
    create: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_wal_log_tenant ON wal_log (tenant, id)',
    drops: [],
  },
  {
    // The lookup of imported facts; see SAME_FACT in knowledge-graph.ts. The byte order
    // makes this the only index that the lookup can use. The planner gave the same cost to
    // idx_kgt_object_newest, which reads each fact of the object: 37 new facts of an object
    // with 20,000 facts read 12,173 blocks, and 111 with this index (issue #97).
    name: 'idx_kgt_import_c',
    create: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_kgt_import_c ON kg_triples (tenant, subject COLLATE "C", predicate COLLATE "C", object COLLATE "C")',
    drops: ['idx_kgt_import_key'],
  },
  {
    // The important chunks of one project, for the wake-up of a session; see topImportantChunks in
    // pg.ts. The included columns are those that the row policies and the filters read, so the
    // search stays in the index and only the chunks of the answer are read from the table.
    name: 'idx_chunks_important_project',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chunks_important_project ON memory_chunks
      (tenant, project_path, (COALESCE(NULLIF(substring(chunk_type FROM 'imp([0-9])'), '')::int, 0)) DESC, mtime DESC)
      INCLUDE (source_type, chunk_id, item_id, author_sub, chunk_type)
      WHERE COALESCE(NULLIF(substring(chunk_type FROM 'imp([0-9])'), '')::int, 0) >= 4`,
    drops: [],
  },
];

/**
 * Build the concurrent indexes, then retire what they replace.
 *
 * Best-effort throughout: every search path works on the index it has today, so
 * a failure here degrades speed and never correctness.
 *
 * A CREATE INDEX CONCURRENTLY that fails leaves an INVALID index behind. That
 * index is never used for reads and is still maintained on every write, and
 * `IF NOT EXISTS` sees the name and skips, so the next boot would never retry.
 * Dropping the invalid leftover first makes the retry real.
 */
/**
 * The address that reaches Postgres with no transaction pooler between, or undefined when the deployment has none.
 * Session locks and DDL need it. The charts of the platform set DATABASE_URL_DIRECT for each container.
 */
export const directDatabaseUrl = (): string | undefined =>
  process.env.CHAT_RECALL_DDL_DATABASE_URL || process.env.MIGRATE_DATABASE_URL || process.env.DATABASE_URL_DIRECT || undefined;

/**
 * Run DDL over a connection that reaches Postgres directly.
 *
 * CREATE INDEX CONCURRENTLY cannot run inside a transaction block, so each
 * statement stands alone -- and through pgbouncer's transaction mode that means
 * a preceding `SET statement_timeout = 0` can be left on a different server
 * connection. The chat_recall database sets statement_timeout=30s, which
 * cancelled the trigram build and left an invalid 146 MB index behind.
 *
 * The deployment already provides a direct DSN for its migrate initContainer
 * (postgresql-rw, no pooler). Using it here makes the session settings hold for
 * the length of the build. With no direct DSN configured -- self-host, local,
 * tests -- this falls back to the ordinary connection, where there is no pooler
 * between the setting and the statement.
 */
async function withDdlConnection<T>(poolUrl: string, fn: (c: any) => Promise<T>): Promise<T> {
  const direct = directDatabaseUrl();
  // A pool of one connection that this call owns. The end of the pool closes the
  // connection, so its session settings and its locks go with it.
  const pool = await pgPoolBuilder()(direct || poolUrl, { max: 1 });
  try {
    const client = await pool.connect();
    try {
      await client.query('SET statement_timeout = 0');
      return await fn(client);
    } finally {
      client.release(true);
    }
  } finally {
    await pool.end().catch((e: unknown) => {
      console.warn(`[schema] the pool of the index build did not close (${e instanceof Error ? e.message : String(e)})`);
    });
  }
}

export async function buildConcurrentIndexes(client: { query: (sql: string, params?: unknown[]) => Promise<any> }): Promise<void> {
  // Its own mutex, held for the whole build. The schema mutex is released after
  // 60 seconds by a waiter, and a CREATE INDEX CONCURRENTLY over a large table
  // runs for longer than that, so a second pod would arrive mid-build, read the
  // half-built index as INVALID, and drop it out from under the first.
  //
  // try-lock and return: another pod is already building these, and the next
  // boot picks up whatever is left.
  const got = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [INDEX_LOCK_KEY]);
  if (!got.rows?.[0]?.ok) return;
  // CREATE INDEX CONCURRENTLY waits for transactions that started before it.
  // That wait is the mechanism working, and the bootstrap connection's 30s
  // lock_timeout would abort it as a failure.
  await client.query("SET lock_timeout = '0'");
  try {
  for (const idx of CONCURRENT_INDEXES) {
    try {
      const invalid = await client.query(
        `SELECT 1 FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
          WHERE c.relname = $1 AND NOT i.indisvalid`, [idx.name]);
      if (invalid.rowCount) await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${idx.name}`);
      await client.query(idx.create);
      const ok = await client.query(
        `SELECT c.reloptions FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
          WHERE c.relname = $1 AND i.indisvalid`, [idx.name]);
      if (!ok.rowCount) continue;
      for (const dead of idx.drops) await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${dead}`);
      if (idx.mergedByWorker && !ok.rows[0].reloptions?.includes(`gin_pending_list_limit=${PENDING_LIST_KB}`)) {
        await raisePendingListLimit(client, idx.name);
      }
    } catch (e) {
      console.warn(`[schema] concurrent index ${idx.name} not built (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [INDEX_LOCK_KEY]).catch(() => {});
  }
}

/**
 * The size at which an insert merges the pending list of a search index itself. The default is 4 MB, and
 * production fills that in about 15 minutes. 16 MB holds about an hour of new text, so an insert merges
 * only after the workers stood still.
 */
const PENDING_LIST_KB = 16 * 1024;

/**
 * Set the limit of one index. The change locks the index against reads for a moment, so
 * it waits one second at most for a reader, and the next start tries again.
 */
async function raisePendingListLimit(client: { query: (sql: string, params?: unknown[]) => Promise<any> }, name: string): Promise<void> {
  await client.query("SET lock_timeout = '1s'");
  try {
    await client.query(`ALTER INDEX ${name} SET (gin_pending_list_limit = ${PENDING_LIST_KB})`);
  } catch (e) {
    console.warn(`[schema] the pending list limit of ${name} is not set (${e instanceof Error ? e.message : String(e)})`);
  } finally {
    await client.query("SET lock_timeout = '0'");
  }
}

export interface PendingMerge { index: string; pages: number }

/**
 * Merge the pending list of each search index (issue #62).
 *
 * A GIN index collects new entries in a list, and the insert that fills the list merges all of it. In
 * production that insert took 2.3 to 11.7 s, in 31 syncs between 18:15 UTC on 2026-12-29 and 02:15 on
 * 2026-12-30. A worker calls this each minute, so the list stays short and a sync only appends to it.
 */
export async function mergePendingSearchEntries(poolUrl: string): Promise<PendingMerge[]> {
  const names = CONCURRENT_INDEXES.filter((i) => i.mergedByWorker).map((i) => i.name);
  // No row for an index that is absent or that a build has not finished.
  return withDdlConnection(poolUrl, async (client) => (await client.query(
    `SELECT n.name AS index, gin_clean_pending_list(i.indexrelid)::int AS pages
       FROM unnest($1::text[]) WITH ORDINALITY AS n(name, pos)
       JOIN pg_index i ON i.indexrelid = to_regclass(n.name) AND i.indisvalid
      ORDER BY n.pos`, [names])).rows);
}

/** The chunks that one pass of moveChunkRows looks at. */
const MOVE_PAGE = 1000;
/** The columns of a chunk that stay in its row. The word list does too, and the database makes it. */
const IN_ROW = ['tenant', 'chunk_id', 'item_id', 'source_type', 'title', 'chunk_type', 'project_path', 'project_id', 'file_path', 'author_sub', 'author_device'];

/**
 * Put the columns of the next chunks into their rows, all but the text (munhq/chat-recall#95). A change of the storage
 * of a column applies to the rows that a statement writes after it, so this writes each older row with a value out of
 * line again. A pass takes one page of one workspace, and chunk_row_moves holds the place. It gives null when no
 * workspace is left.
 */
export async function moveChunkRows(poolUrl: string, page = MOVE_PAGE): Promise<{ looked: number; moved: number } | null> {
  return withDdlConnection(poolUrl, async (client) => {
    const next = (await client.query(
      `SELECT t.tenant, coalesce(m.after_chunk, '') AS after_chunk
         FROM (SELECT tenant FROM tenants UNION SELECT 'default') t LEFT JOIN chunk_row_moves m USING (tenant)
        WHERE m.done IS NOT TRUE ORDER BY m.tenant IS NULL, t.tenant LIMIT 1`)).rows[0];
    if (!next) return null;
    await client.query('BEGIN');
    try {
      await client.query(`SELECT set_config('app.tenant', $1, true), set_config('app.viewer', '*', true)`, [next.tenant]);
      // A joined empty string makes a new value, which goes into the row. The value that the row points to stays out of
      // line when it does not change. A write of `title` makes the word list again. Each value stays the same.
      const { rows: [pass] } = await client.query(
        `WITH page AS MATERIALIZED (
           SELECT chunk_id, num_nonnulls(${IN_ROW.map((column) => `pg_column_toast_chunk_id(${column})`).join(', ')}, pg_column_toast_chunk_id(tsv)) > 0 AS outside
             FROM memory_chunks WHERE tenant = $1 AND chunk_id > $2 ORDER BY chunk_id LIMIT $3
         ), moved AS (
           UPDATE memory_chunks c SET ${IN_ROW.map((column) => `${column} = c.${column} || ''`).join(', ')} FROM page p
            WHERE p.outside AND c.tenant = $1 AND c.chunk_id = p.chunk_id RETURNING 1
         ), place AS (
           INSERT INTO chunk_row_moves (tenant, after_chunk, done)
           SELECT $1, coalesce(max(chunk_id), $2), count(*) < $3 FROM page
           ON CONFLICT (tenant) DO UPDATE SET after_chunk = excluded.after_chunk, done = excluded.done
         )
         SELECT (SELECT count(*) FROM page)::int AS looked, (SELECT count(*) FROM moved)::int AS moved`, [next.tenant, next.after_chunk, page]);
      await client.query('COMMIT');
      return pass;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  });
}

/**
 * Apply the schema DDL, retrying a lock conflict.
 *
 * Split out of ensurePgSchema so the retry is testable without a database.
 * `sleep` is injectable for the same reason — the tests must not actually wait
 * out the backoff.
 */
export async function applySchemaWithRetry(
  run: (sql: string) => Promise<unknown>,
  sql: string,
  opts: { maxAttempts?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<number> {
  const maxAttempts = opts.maxAttempts ?? SCHEMA_MAX_ATTEMPTS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      await run(sql);
      return attempt;
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (!code || !RETRYABLE_LOCK_CODES.has(code) || attempt >= maxAttempts) throw err;
      // Jittered backoff. Without the jitter, two pods that deadlocked together
      // wake together and deadlock again on the same schedule.
      const backoff = Math.min(250 * 2 ** (attempt - 1), 4000) + Math.floor(Math.random() * 250);
      await sleep(backoff);
    }
  }
}

/**
 * Count the chunks of each workspace that has no kept counts yet (munhq/chat-recall#79). The hash of the schema is
 * recorded after the fill, so a server that stops in the middle leaves the rest to the next start.
 */
export async function fillChunkTotals(client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }): Promise<void> {
  const { rows } = await client.query(
    `SELECT t.tenant FROM (SELECT tenant FROM tenants UNION SELECT 'default') t
      WHERE NOT EXISTS (SELECT 1 FROM chunk_totals_filled f WHERE f.tenant = t.tenant) ORDER BY 1`);
  for (const { tenant } of rows) {
    // Each step is a transaction of its own, so the locks of a workspace end before the next one.
    for (const step of ['chunk_totals_fill', 'chunk_totals_fill_owners']) {
      await applySchemaWithRetry((sql) => client.query(sql, [tenant]), `SELECT ${step}($1)`); // desk: allow Q-PERF-5 one short transaction for each workspace
    }
  }
}

/** Count the items that each workspace already has (#129). A second run adds only what the kept sums miss. */
export async function fillItemTotals(client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }): Promise<void> {
  const { rows } = await client.query(`SELECT tenant FROM tenants UNION SELECT 'default' ORDER BY 1`);
  for (const { tenant } of rows) {
    await applySchemaWithRetry((sql) => client.query(sql, [tenant]), 'SELECT item_totals_fill($1)'); // desk: allow Q-PERF-5 one short transaction for each workspace
  }
}

/** The hash of a schema text, as recorded in `schema_bootstrap`. */
export function schemaHash(sql: string): string {
  return createHash('sha256').update(sql).digest('hex');
}

/** The hash of the schema last applied to this database, or null when none is recorded. */
async function appliedSchemaHash(client: any): Promise<string | null> {
  try {
    const r = await client.query('SELECT schema_hash FROM schema_bootstrap WHERE id = 1');
    return r.rows[0]?.schema_hash ?? null;
  } catch (err) {
    if ((err as { code?: string })?.code === '42P01') return null; // undefined_table: never bootstrapped
    throw err;
  }
}

export async function ensurePgSchema(databaseUrl?: string): Promise<void> {
  const url = databaseUrl || process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;
  if (!url) return; // not a Postgres deployment — nothing to bootstrap
  let ready = SCHEMA_READY.get(url);
  if (!ready) {
    ready = (async () => {
      const pool = await openPgPool(url);
      const { PG_SCHEMA } = await import('./pg-schema.js');
      const wanted = schemaHash(PG_SCHEMA);
      // A server that finds its schema in place takes no lock. This is the usual start: each server that the load
      // adds, and each rollout with no schema change.
      if (await appliedSchemaHash(pool) !== wanted) await withDdlConnection(url, async (client) => {
        // The lock belongs to a session of Postgres, so it needs one connection from the lock to the unlock. The
        // app reaches Postgres through a pooler in transaction mode, where each statement can run on another
        // connection: the unlock then missed the lock, the lock stayed on a shared connection, and 25 of 230 starts
        // in two days waited the full 60 seconds. withDdlConnection goes to Postgres directly, with no statement timeout.
        await client.query("SET lock_timeout = '30s'");
        // Cross-PROCESS mutex. SCHEMA_READY above only dedupes within one
        // process, but a rollout boots every replica at once (server + worker)
        // and each runs this same DDL: their ALTER TABLEs grab
        // AccessExclusiveLock on overlapping tables in interleaved order and
        // deadlock (40P01), which crash-loops pods through the rollout. One
        // applier at a time removes the interleaving entirely.
        //
        // try-lock + bounded wait rather than pg_advisory_lock: lock_timeout
        // does NOT apply to advisory locks, so an unconditional wait could hang
        // boot forever behind a wedged holder. After the budget we apply anyway
        // — the DDL is idempotent, so the worst case is exactly today's
        // behavior, never a pod that refuses to start.
        const deadline = Date.now() + SCHEMA_LOCK_WAIT_MS;
        let held = false;
        while (Date.now() < deadline) {
          const r = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [SCHEMA_LOCK_KEY]);
          if (r.rows[0]?.ok) { held = true; break; }
          await new Promise((res) => setTimeout(res, 500));
        }
        try {
          // Retry on a lock conflict. The advisory lock above serialises the
          // APPLIERS, but it cannot serialise the rest of the cluster: during a
          // rolling deploy the outgoing pods are still serving traffic, so an
          // ordinary SELECT holds AccessShareLock on a table this DDL wants
          // AccessExclusiveLock on. Observed in production as 40P01 between
          // memory_chunks and session_metadata, which exited the pod and
          // crash-looped it through every rollout.
          //
          // The window is wide because PG_SCHEMA is one multi-statement string,
          // which Postgres runs as a single implicit transaction — every lock it
          // takes is held until the last statement. Splitting it is not safe
          // (the body contains $$-quoted blocks), and the DDL is idempotent, so
          // retrying the whole thing is both correct and much simpler than
          // making the window narrower.
          // Skip the DDL when this database already has this exact schema. Even
          // an ALTER TABLE … ADD COLUMN IF NOT EXISTS that changes nothing takes
          // AccessExclusiveLock, and every boot took it on raw_sessions,
          // session_metadata and the other hot tables while the outgoing pods
          // still ingested syncs. One rollout lost a sync to it: 40P01 between a
          // RowExclusiveLock on session_metadata and an AccessExclusiveLock on
          // raw_sessions, 90 s after the new pods started.
          //
          // To force a re-apply after a change made by hand, delete the row in
          // schema_bootstrap.
          if (await appliedSchemaHash(client) !== wanted) {
            await applySchemaWithRetry((sql) => client.query(sql), PG_SCHEMA);
            await fillChunkTotals(client);
            await fillItemTotals(client);
            await client.query(
              `INSERT INTO schema_bootstrap (id, schema_hash, applied_at) VALUES (1, $1, now())
               ON CONFLICT (id) DO UPDATE SET schema_hash = EXCLUDED.schema_hash, applied_at = EXCLUDED.applied_at`,
              [wanted]);
          }
        } finally {
          if (held) await client.query('SELECT pg_advisory_unlock($1)', [SCHEMA_LOCK_KEY]).catch(() => {});
        }
      });
      // DETACHED, and after the schema mutex is released. A CREATE INDEX
      // CONCURRENTLY over memory_chunks runs for minutes, and ensurePgSchema is
      // awaited before the server listens: awaiting the build here meant a pod
      // answered no probe until it finished. Kubernetes killed them for it --
      // "Container chat-recall failed liveness probe, will be restarted",
      // exit 137, three restarts during one rollout.
      //
      // Detaching costs nothing, because the index being built is not the one
      // serving reads. Search runs on the existing index until the replacement
      // reports indisvalid, which is also the only thing that triggers the
      // drop. A pod that exits mid-build leaves an invalid index, and the next
      // boot drops it and starts again.
      void withDdlConnection(url, (c) => buildConcurrentIndexes(c)).catch(() => {});
    })();
    SCHEMA_READY.set(url, ready);
    // A failed bootstrap (db down at boot) must not poison forever — retry next call.
    ready.catch(() => SCHEMA_READY.delete(url));
  }
  return ready;
}

/** End every cached pool. For process shutdown and tests only. */
export async function closePgPools(): Promise<void> {
  const pools = [...POOLS.values()];
  POOLS.clear();
  SCHEMA_READY.clear();   // a re-opened pool must re-assert schema
  await Promise.all(pools.map(async (p) => { try { await (await p).end(); } catch { /* closing */ } }));
}

export function pgTenant(t?: string): string {
  return t || process.env.CHAT_RECALL_TENANT || 'default';
}

/**
 * Run a single query inside a tenant-scoped transaction. `SET LOCAL` (via
 * set_config(..., true)) binds the `app.tenant` GUC for THIS transaction only,
 * so Row-Level-Security policies isolate rows by tenant. LOCAL is mandatory:
 * a session-level SET would leak the tenant across the shared pool's next
 * checkout. Self-host pins tenant='default' and the policy passes trivially.
 *
 * On a pool of `openPgPoolRo`, the whole transaction runs again when the replica cancels it.
 */
export async function tenantQuery(
  pool: any, tenant: string, sql: string, params: unknown[] = [], opts: TenantQueryOptions = {},
): Promise<any> {
  const primary = primaryOf.get(pool);
  const once = () => tenantQueryOnce(pool, tenant, sql, params, opts);
  return primary ? readOnReplica(once, async () => tenantQueryOnce(await primary(), tenant, sql, params, opts)) : once();
}

export interface TenantQueryOptions {
  /**
   * `SET LOCAL lock_timeout` for this transaction, in ms.
   *
   * For a caller that would rather FAIL than wait behind a lock — monitoring
   * reads, above all. A tenant-scoped read touching several tables holds
   * ACCESS SHARE on each one for the length of the transaction, and the
   * migrate init container runs `ALTER TABLE … ADD COLUMN IF NOT EXISTS` on
   * every pod start (so on every autoscaler event). That is a lock cycle, and
   * Postgres resolves it by killing one side: production logged `deadlock
   * detected` on the metrics scrape, and the victim could just as easily have
   * been the migration — a failed migration crashloops a pod.
   *
   * With a timeout the reader gives up quickly and its caller serves the last
   * snapshot, so monitoring can never be the reason a schema change fails.
   */
  lockTimeoutMs?: number;
}

async function tenantQueryOnce(
  pool: any, tenant: string, sql: string, params: unknown[], opts: TenantQueryOptions,
): Promise<any> {
  const c = await pool.connect();
  // A connection-level error (server closing the backend, pooler reset, FATAL
  // termination) is emitted as an 'error' event on the client — with NO listener
  // Node treats it as fatal and CRASHES the process. Swallow it here so it
  // surfaces only as the query rejection caught below; the broken client is then
  // discarded by the pool on release.
  const onErr = () => { /* handled via the query rejection */ };
  c.on('error', onErr);
  try {
    await c.query('BEGIN');
    await setScopeGucs(c, tenant);
    if (opts.lockTimeoutMs && Number.isFinite(opts.lockTimeoutMs)) {
      // A literal, not a bound parameter: SET does not accept placeholders. The
      // value is an integer we produced, never caller text.
      await c.query(`SET LOCAL lock_timeout = ${Math.max(1, Math.floor(opts.lockTimeoutMs))}`);
    }
    const r = await c.query(sql, params);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    c.removeListener('error', onErr);
    c.release();
  }
}

/**
 * Is this error the replica being UNAVAILABLE, rather than the query being wrong?
 *
 * The distinction decides whether retrying on the primary is honest. A syntax
 * error would fail identically there; a backend that is shutting down would not.
 *
 * `FATAL`/`PANIC` covers the case that actually happened: a CloudNativePG
 * failover put the replica into "the database system is shutting down" (08P01,
 * severity FATAL) and the pooler answered "server login has been failing" with
 * the same class. Postgres class 08 is connection-exception, 57P0x is
 * shutdown/cannot-connect-now, and the Node codes are the socket giving up.
 */
function isReplicaUnavailable(e: unknown): boolean {
  const err = e as { code?: unknown; severity?: unknown } | null | undefined;
  if (!err || typeof err !== 'object') return false;
  const sev = String(err.severity ?? '');
  if (sev === 'FATAL' || sev === 'PANIC') return true;
  const code = String(err.code ?? '');
  if (code.startsWith('08')) return true;                       // connection exception
  return ['57P01', '57P02', '57P03',                            // shutdown / cannot connect now
    'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EPIPE'].includes(code);
}

/** Rate-limit the "degraded to primary" warning: a dead replica must not flood. */
let lastRoWarnAt = 0;

/**
 * A lag-tolerant READ, with the primary as its fallback.
 *
 * WHY THIS EXISTS. `PgStore.init` validated the replica once, at startup, and
 * degraded to the primary if it was unreachable — but a replica does not only
 * fail at startup. A failover took ours away mid-life, the metadata caches call
 * `openPgPoolRo()` directly with no such guard, and `/api/conversations/recent`
 * answered 500 while the primary was healthy and serving everything else. The
 * log even said "using primary for reads", from the one path that did fall back,
 * which made the failure read like something else entirely.
 *
 * The fallback therefore belongs to the QUERY, not to startup, and to one
 * function rather than each caller. Safe by construction: every caller of this
 * is a pure, lag-tolerant SELECT (a stale miss recomputes), so the primary is
 * always a correct place to ask — it is only ever more current.
 */
export async function tenantQueryRo(
  roPool: any, rwPool: any, tenant: string, sql: string, params: unknown[] = [],
  opts: { lockTimeoutMs?: number } = {},
): Promise<any> {
  if (!roPool || roPool === rwPool) return tenantQuery(rwPool, tenant, sql, params, opts);
  try {
    return await readOnReplica(
      () => tenantQueryOnce(roPool, tenant, sql, params, opts),
      () => tenantQueryOnce(rwPool, tenant, sql, params, opts),
    );
  } catch (e) {
    if (!isReplicaUnavailable(e)) throw e;
    const now = Date.now();
    if (now - lastRoWarnAt > 60_000) {
      lastRoWarnAt = now;
      const { createLogger } = await import('../logger.js');
      createLogger('pg').warn({ err: e }, 'read replica unavailable — this read fell back to the primary');
    }
    return await tenantQuery(rwPool, tenant, sql, params, opts);
  }
}

/**
 * Run MANY statements inside ONE tenant-scoped transaction (one BEGIN/SET
 * GUC/COMMIT, one connection). Use this whenever a write touches more than one
 * row/statement — calling tenantQuery per row pays the BEGIN+SET+COMMIT
 * round-trips every time, which is what made bulk ingest do thousands of
 * round-trips. The callback gets the checked-out client; issue `client.query`
 * directly inside it. Rolls back and rethrows on error.
 */
export async function tenantTx<T>(pool: any, tenant: string, fn: (client: any) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  // See tenantQuery: a connection 'error' with no listener crashes the process.
  const onErr = () => { /* handled via the query/await rejection */ };
  c.on('error', onErr);
  try {
    await c.query('BEGIN');
    await setScopeGucs(c, tenant);
    // The callback may hold this tx open across slow work — the summary worker
    // runs a multi-second LLM call INSIDE the tx (it deliberately holds the
    // FOR UPDATE … SKIP LOCKED locks to dedupe across replicas). That makes the
    // connection "idle in transaction", which Postgres' idle_in_transaction_
    // session_timeout FATALs → unhandled client error → worker crashloop. Disable
    // that timeout for THIS tx only; the app-level operation timeout bounds it.
    await c.query('SET LOCAL idle_in_transaction_session_timeout = 0');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    c.removeListener('error', onErr);
    c.release();
  }
}

/**
 * Build + run param-chunked multi-row INSERTs on an already-open client (inside
 * a tenantTx). Splits rows so the bound-parameter count stays well under
 * Postgres's 65535 limit. `conflictSql` is appended verbatim (e.g. an
 * `ON CONFLICT … DO UPDATE …`). De-dupe conflict keys BEFORE calling — a single
 * INSERT cannot hit the same ON CONFLICT key twice. The result is the rows of a
 * `RETURNING` in `conflictSql`.
 */
export async function bulkInsert(
  client: any,
  table: string,
  columns: string[],
  rows: unknown[][],
  conflictSql = '',
): Promise<any[]> {
  const returned: any[] = [];
  if (rows.length === 0) return returned;
  const cols = columns.length;
  const maxRows = Math.max(1, Math.floor(60000 / cols));
  const colList = columns.join(',');
  for (let off = 0; off < rows.length; off += maxRows) {
    const slice = rows.slice(off, off + maxRows);
    const params: unknown[] = [];
    const tuples = slice.map((row) => {
      const base = params.length;
      for (const v of row) params.push(v);
      return '(' + columns.map((_, i) => `$${base + i + 1}`).join(',') + ')';
    });
    const r = await client.query(`INSERT INTO ${table} (${colList}) VALUES ${tuples.join(',')} ${conflictSql}`, params);
    for (const row of r?.rows ?? []) returned.push(row);
  }
  return returned;
}
