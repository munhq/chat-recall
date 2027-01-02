import { Readable } from 'node:stream';
import { gunzipPieces } from '../gunzip-pieces.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'crypto';
import { tenantQuery, tenantTx, bulkInsert, tenantQueryRo, viewerGuc, withViewerOn, SYNC_CHUNK_NUMBER } from './pg-pool.js';
import { writeSessionMetaRows, readStaleMarkers, writeComputeRows, writeToolTitleRows, writeOutcomeRows } from './caches.js';
import { upsertKgEntities, importKgTriples } from './knowledge-graph.js';
import { isEmptyBatch, emptyCounts, type IngestBatch, type IngestCounts } from './ingest-batch.js';
import { codeFindingId, codeFindingIds, codeHotspotId, codeActionId } from '../../types/code-intel.js';
/**
 * PgStore — Postgres StorageDriver for team/cloud mode. Real implementation
 * (no longer a stub). Every table carries a `tenant` column so one Postgres
 * serves many teams; this store is scoped to a single tenant (default
 * 'default' for solo/self-host). Mirrors MemoryStore's behavior; the few
 * SQLite-specific bits (FTS5 → tsvector, json_extract → jsonb ->>) are
 * translated to their Postgres equivalents.
 *
 * `pg` is dynamic-imported in init() so the default SQLite path never loads it.
 */

import type { MemoryStore } from '../memory-store.js';
import type {
  SourceType, MemoryItem, MemoryLink, MemoryChunk, MemoryMetadataRow, MemoryLinkRow, MemorySearchResult,
} from '../../types/memory.js';
import type {
  StorageDriver, RawSessionArchive, TopicSessions, TeamTask, TeamTaskComment, TeamTaskCount, CreateTeamTaskInput, UpdateTeamTaskPatch,
  EndedSessionsQuery, LiveSession, LiveSessionUpdate, SessionMessage, SendSessionMessagesInput,
  CodeProjectSignals, ToolkitItemRow,
} from './driver.js';
import { type ExportPage, ITEM_ROW_BYTES, linesInParts, SessionOwnedElsewhereError, isFolderAddress, normalizeFolder, LIVE_SESSION_STALE_MS } from './driver.js';
import { findingsEvidence, hotspotsEvidence, storedEvidence, type StoredEvidence } from '../code/recommendations.js';
import type { CodeMap } from '../../types/code-intel.js';
import { isPresenceSession, isMessageKind, DEFAULT_MESSAGE_KIND } from '../session-messages.js';
import { resolveProjectId } from '../project-resolver.js';
import { METADATA_VERSION } from '../model-pricing.js';
import { applyChunkPrivacy } from '../secret-redactor.js';
import { SERVER_DETECTOR } from '../secret-detectors.js';
import { currentAuthor, runUnrestricted } from './tenant-context.js';
import { getObjectStore, rawObjectKey, contentObjectKey, contentDigest, gzipTextAsync, readCachedBody } from './object-store.js';
import { isStagedSegment, REBUILD_SUFFIX, tailOfSession, tailRange, tailRanges, TAIL_SESSIONS, TAIL_IN_RANGE, messagesOf, VISIT_SEGMENTS, TAIL_SOURCE_TYPE, TAIL_INLINE_MAX_BYTES, TAIL_COMPACT_MAX_SEGMENTS, TAIL_COMPACT_MAX_BYTES, TAIL_COMPACT_IDLE_MS, TAIL_SEGMENT_TARGET_BYTES, tailRowId, parseTailRowId, tailStateOf, mergeEnvelopeWithTails, pageEnvelope, peekEnvelopeTail, markerTail, planPageRead, rebuildTailId, repairTailId, splitInRowRebuild, scanEnvelopeText, INGEST_PARSE_MAX_BYTES, splitIntoPages, TAIL_REPAGE_MIN_BASE_BYTES, type EnvelopePage, type TailBody, type TailState } from './session-tails.js';
import { cachedSample, FTS_RANK_CAP, sampleWords, searchUsesIndex, selectiveTerms, estimatedMatches, startPercent, widerPercent, type WordSample } from './fts-terms.js';
import { slowPlan } from './slow-plan.js';
import { createLogger } from '../logger.js';
import { sharedRedis } from './clients.js';
import { embedPolicy, trivialSessionPredicateSql } from './embed-policy.js';
import { runAfterCommit, runHooks, type CommitHook } from './after-commit.js';

type Args<M extends keyof MemoryStore> = MemoryStore[M] extends (...a: infer A) => any ? A : never;
type Ret<M extends keyof MemoryStore> = MemoryStore[M] extends (...a: any) => infer R ? Awaited<R> : never;

// mtimes originate from `stat.mtimeMs`, which carries a sub-millisecond
// fractional part. SQLite's dynamic typing stores it verbatim, but Postgres
// BIGINT columns reject `1773833703469.8425`. Floor to whole ms at every pg
// bind site — both writes and equality-reads (compute_cache/content_cache
// look up by `mtime = $n`, so write and read must coerce identically or the
// cache would never hit).
export function intMs(x: unknown): number { return Math.floor(Number(x) || 0); }

/** (database, tenant) pairs whose row this process has already written. */
const TENANT_BOOTSTRAPPED = new Map<string, Promise<unknown>>();

/**
 * How many trigram candidates the typo fallback will rank.
 *
 * Ranking is per candidate and the cost is the heap fetch plus the visibility
 * subquery, so the ceiling on candidates is the ceiling on latency. 2,000 puts
 * the worst measured query at 1.6s against a 2.5s cap; ranking all 50,942 of
 * them took 13.7s and the cap threw the results away.
 *
 * It is a SAMPLE, not the best 2,000: the bitmap yields rows in physical order,
 * so a query with more candidates than this ranks an arbitrary subset. That is
 * the trade — an approximate answer for a misspelling, rather than the empty
 * one a timeout produces.
 */
const TRGM_CANDIDATE_CAP = 2000;

/**
 * How many ts_rank-ordered rows the full-text search ranks before it joins the
 * row bodies back in (`#10`).
 *
 * The old query computed ts_rank, the normalized window and the recency prior
 * over EVERY matching chunk and selected `text` for all of them. A common term
 * matches tens of thousands of chunks, so the query detoasted the whole match
 * set — measured 8,969 ms mean on production. Ranking a bounded candidate set
 * first, then fetching the body only for the rows that survive, keeps the answer
 * identical for the top 20 (a candidate below this cap cannot overcome a 0.15
 * recency bonus against a full-rank hit) while skipping the detoast and the
 * second sort for the rest.
 *
 * 500, not 200: a query whose top hits are all subagent/tool-result rows
 * (demoted ×0.4/×0.5) needs headroom for the primary rows below them to still
 * enter the top 20. Raise it only with a measurement; it is a bound on latency,
 * not a quality knob.
 */
const FTS_CANDIDATE_CAP = 500;
const searchLog = createLogger('search');

/** A list with more rows than this one uses `qrWide`. */
const WIDE_ROWS = 500;

/** How `qrWide` reads the text of a column. */
type WideColumns = Record<string, 'text' | 'number' | 'boolean'>;
const WIDE_VALUE = { text: (v: string) => v, number: Number, boolean: (v: string) => v === 'true' };

const ITEM_COLUMNS: WideColumns = {
  id: 'text', source_type: 'text', title: 'text', project_path: 'text', project_id: 'text',
  content_preview: 'text', file_path: 'text', mtime: 'number', indexed_at: 'number', extra_json: 'text',
};
const TOOLKIT_ITEM_COLUMNS: WideColumns = { id: 'text', source_type: 'text', name: 'text', tool: 'text', device: 'text', readonly: 'boolean', shared: 'boolean' };
/** The columns that `rowToTeamTask` reads. */
const TASK_COLUMNS: WideColumns = {
  id: 'text', project_id: 'text', title: 'text', description: 'text', status: 'text', assignee_sub: 'text',
  created_by: 'text', blocks: 'text', blocked_by: 'text', linked_session_id: 'text', linked_finding_id: 'text',
  linked_finding_identity: 'text', closed_reason: 'text', done_evidence_json: 'text', due: 'number',
  created_at: 'number', updated_at: 'number',
};
/** The columns that `pgRowToCodeFinding` reads. */
const CODE_FINDING_COLUMNS: WideColumns = {
  id: 'text', project_id: 'text', category: 'text', severity: 'text', file: 'text', line: 'number', rule: 'text',
  title: 'text', snippet: 'text', why: 'text', agent_prompt: 'text', status: 'text', first_seen_at: 'number',
  last_seen_at: 'number', extra_json: 'text',
};

/** The databases whose search index this process has checked. */
const INDEX_CHECKED = new Set<string>();

/** A stored body above this size is read in pieces of this size. */
const BODY_PIECE_CHARS = 8 * 1024 * 1024;
/**
 * Inside the transaction of an ingest, a body or an archive up to this size is
 * committed in its row and goes to object storage after the commit. The upload of
 * one body took 0.5 to 1.0 s on 2026-12-28, and the request waited for it (issue #62).
 * It is below BODY_PIECE_CHARS, so each reader takes such a body with one read of its row.
 */
const ROW_FIRST_MAX_BYTES = 4 * 1024 * 1024;
/**
 * The work that waits for the commit of a transaction opened by `tx`. A delete of an
 * old object ran before that commit, found the old row that still named the object,
 * and kept it: each rewrite of a body outside an ingest left one object behind.
 */
const TX_HOOKS = new AsyncLocalStorage<CommitHook[]>();
/** Bodies that one pass moves at the same time. */
const MOVES_AT_ONCE = 4;
/** A staged part of a session that changed in this time belongs to a rebuild that is still arriving. */
const REBUILD_ARRIVES_MS = 60 * 60 * 1000;
/**
 * A row of raw_sessions that holds an archive. A restore of the database in
 * November 2026 left out the columns of the object keys, and its rows have
 * neither a key nor bytes. Such a row counts as no archive, so that a sync
 * stores the archive again (issue #94).
 */
const HAS_ARCHIVE = `(object_key <> '' OR gz IS NOT NULL)`;
/** The archive bytes that one statement of rawSessions sends. */
const RAW_BATCH_BYTES = 8 * 1024 * 1024;

/**
 * The sessions that the viewer can see, read one time. A join on memory_metadata
 * looked for the session of each finding: 30,000 blocks for 10,000 findings.
 */
const VISIBLE_SESSIONS = `WITH sessions AS MATERIALIZED (
         SELECT id, project_path, title, mtime FROM memory_metadata WHERE tenant=$1 AND source_type='session')`;

interface CachedContentRow { id: string; sourceType: string; mtime: number; content: string; messageCount?: number }
/** A content row whose body is stored: in object storage under `objectKey`, or in `contentJson`. */
interface PreparedContent { r: CachedContentRow; body: string; contentJson: string; objectKey: string; hash: string; bytes: number }
/** The stored row has the body of the new row, and object storage holds it. */
const SAME_STORED_BODY = `content_cache.object_key <> '' AND excluded.object_key = '' AND excluded.content_hash <> '' AND content_cache.content_hash = excluded.content_hash`;
const md5 = (text: string): string => createHash('md5').update(text, 'utf8').digest('hex');
/** One text for the values of a chunk that the upsert compares. */
const chunkMark = (values: unknown[]): string => JSON.stringify(values);
interface SessionTailRow { sessionId: string; seq: number; mtime: number; tail: TailBody }
const tailContentRows = (rows: SessionTailRow[]): CachedContentRow[] => rows.map((r) => ({
  id: tailRowId(r.sessionId, r.seq), sourceType: TAIL_SOURCE_TYPE, mtime: r.mtime, content: JSON.stringify(r.tail),
  messageCount: r.tail.messages.length,
}));

export class PgStore implements StorageDriver {
  private pool: any;
  /** Read pool → replica (`-pooler-ro`) when DATABASE_URL_RO is set; otherwise
   *  aliases the write pool. Heavy, lag-tolerant SELECTs use this to offload the
   *  primary. Writes + read-after-write always use the write pool. */
  private roPool: any;
  private readonly databaseUrl: string;
  private readonly roUrl: string;
  private readonly tenant: string;
  /** The client of the transaction opened by `withTransaction`, while it runs. */
  private pinned: any = null;
  /** Work that must wait for the pinned transaction to commit. See afterCommit. */
  private committed: CommitHook[] = [];

  constructor(databaseUrl?: string, tenant?: string) {
    this.databaseUrl =
      databaseUrl || process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL || '';
    // Optional read-replica DSN. Unset ⇒ reads share the write pool (local,
    // self-host, tests — unchanged behaviour).
    this.roUrl = process.env.DATABASE_URL_RO || process.env.CHAT_RECALL_DATABASE_URL_RO || '';
    this.tenant = tenant || process.env.CHAT_RECALL_TENANT || 'default';
  }

  async init(): Promise<void> {
    if (!this.databaseUrl) throw new Error('PgStore: no DATABASE_URL configured');
    const { openPgPool, ensurePgSchema } = await import('./pg-pool.js');
    // Primary (writable) pool. openPgPool is pure now — DDL is a separate,
    // explicit, primary-only step (replica tables arrive via replication).
    this.pool = await openPgPool(this.databaseUrl);
    await ensurePgSchema(this.databaseUrl);
    // Read pool → replica when a distinct RO DSN is configured; else alias rw.
    // Opened PURE (never schema-bootstrapped — a replica rejects DDL). If the
    // replica can't be opened/reached, degrade reads to the primary rather than
    // fail the whole store: a replica hiccup must never take ingest down too.
    if (this.roUrl && this.roUrl !== this.databaseUrl) {
      try {
        const ro = await openPgPool(this.roUrl);
        await ro.query('SELECT 1');   // validate reachable before trusting it for reads
        this.roPool = ro;
      } catch (e) {
        const { createLogger } = await import('../logger.js');
        createLogger('pg').warn({ err: e }, 'read-replica pool unavailable — using primary for reads');
        this.roPool = this.pool;
      }
    } else {
      this.roPool = this.pool;
    }
    // display_name = tenant keeps migrated databases happy (legacy schema
    // declared the column NOT NULL).
    //
    // Once per process per (database, tenant). A store is constructed per
    // request, so in production this ran on every push — five round trips
    // (BEGIN, two set_config, the INSERT, COMMIT) to insert a row that was
    // already there, and one PgBouncer checkout out of a pool of 20.
    const bootKey = `${this.databaseUrl}\u0000${this.tenant}`;
    //
    // Requests that start at the same time share the insert. The next store tries
    // again after an insert that failed.
    let inserted = TENANT_BOOTSTRAPPED.get(bootKey);
    if (!inserted) {
      inserted = this.q(`INSERT INTO tenants (tenant, display_name, created_at) VALUES ($1, $1, $2) ON CONFLICT DO NOTHING`, [this.tenant, Date.now()]);
      TENANT_BOOTSTRAPPED.set(bootKey, inserted);
      inserted.catch(() => TENANT_BOOTSTRAPPED.delete(bootKey));
    }
    await inserted;
  }

  /**
   * Run everything `fn` does on ONE transaction.
   *
   * Tenant scoping is a transaction-local GUC (`set_config(..., true)`), which
   * RLS reads, so a statement outside a transaction has no tenant and every
   * single-statement call has to open its own. Measured on the real ingest
   * route: 6 transactions and 40 round trips, 25 of them BEGIN, COMMIT and
   * set_config. Against PgBouncer in transaction mode each of those six also
   * checks a server connection out of a pool of 20 and hands it back.
   *
   * With the client pinned here, the GUCs are set once and `q`/`qr`/`one`/`tx`
   * run their statements on it directly: one transaction, one checkout.
   *
   * Reentrant — a nested call joins the open transaction rather than opening a
   * second one, so a store method that manages its own transaction still works
   * when a caller has already started one.
   */
  async withTransaction<T>(fn: () => Promise<T>, opts: { afterCommit?: 'wait' | 'background' } = {}): Promise<T> {
    if (this.pinned) return fn();
    this.committed = [];
    let result: T;
    try {
      result = await tenantTx(this.pool, this.tenant, async (client: any) => {
        this.pinned = client;
        try { return await fn(); } finally { this.pinned = null; }
      });
    } catch (e) {
      // Rolled back: nothing the hooks would act on was ever committed.
      this.committed = [];
      throw e;
    }
    const hooks = this.committed;
    this.committed = [];
    // The transaction has committed, so its caller has succeeded whatever a
    // hook does next.
    if (opts.afterCommit === 'background') runAfterCommit(hooks);
    else await runHooks(hooks);
    return result;
  }
  /**
   * Call `run` once the data it acts on is committed. `held` tells what it keeps in memory.
   *
   * Object storage is outside the transaction. The ingest purged tombstoned
   * sessions inside its one transaction and deleted their archive objects on
   * the spot, so a request that failed after the purge rolled the raw_sessions
   * rows back and left them naming objects that were gone: every later read of
   * those sessions failed. Inside withTransaction and inside `tx`, the work is
   * queued and runs after COMMIT, and it is dropped on ROLLBACK. Outside both, the
   * statement of the caller has committed, so it runs now.
   *
   * A failure in `run` is logged and does not reach the caller: the data is
   * committed by then, and the request that committed it has succeeded.
   */
  private async afterCommit(run: () => Promise<void>, held: Pick<CommitHook, 'bytes' | 'drop'> = {}): Promise<void> {
    const queue = this.pinned ? this.committed : TX_HOOKS.getStore();
    if (queue) { queue.push({ run, ...held }); return; }
    await run();
  }
  /**
   * Delete archive objects that no committed row names any more.
   *
   * One failure must not abandon the rest, and none fails the caller: an object
   * left behind serves nobody, because a row is what every read consults.
   */
  private async deleteObjectsAfterCommit(keys: string[]): Promise<void> {
    const store = getObjectStore();
    if (!store || keys.length === 0) return;
    await this.afterCommit(async () => {
      // A key that a committed row names again is live. The same body has the same
      // key, so a rebuild staged twice wrote its head under the key that the drop of
      // the first one queued here, and the delete removed the object of the new
      // row: every later read of that session failed with ObjectNotFound (issue #53).
      const live = await runUnrestricted(() => this.q(
        `SELECT object_key FROM content_cache WHERE tenant=$1 AND object_key = ANY($2)
         UNION SELECT object_key FROM raw_sessions WHERE tenant=$1 AND object_key = ANY($2)`,
        [this.t, keys]));
      const named = new Set(live.map((r: any) => r.object_key as string));
      keys = keys.filter((k) => !named.has(k));
      if (keys.length === 0) return;
      const results = await Promise.allSettled(keys.map((k) => store.delete(k)));
      const failed = results.filter((r) => r.status === 'rejected').length;
      if (failed > 0) {
        const { createLogger } = await import('../logger.js');
        const first = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
        createLogger('pg').warn({ err: first.reason, failed, of: keys.length }, 'raw archive: superseded objects not deleted');
      }
    });
  }
  /** Run `fn` on the pinned client under the viewer of the CURRENT author
   *  context, so a runUnrestricted() call inside the transaction elevates the
   *  statements it makes, and only those. See withViewerOn. */
  private onPinned<T>(fn: (client: any) => Promise<T>): Promise<T> {
    const client = this.pinned;
    return withViewerOn(client, () => fn(client));
  }
  /** A client for a multi-statement write: the pinned one when a transaction is
   *  already open, else a fresh transaction of its own. */
  private async tx<T>(fn: (client: any) => Promise<T>): Promise<T> {
    if (this.pinned) return this.onPinned(fn);
    const hooks: CommitHook[] = [];
    const result = await TX_HOOKS.run(hooks, () => tenantTx(this.pool, this.tenant, fn));
    await runHooks(hooks);
    return result;
  }

  private async q(sql: string, params: unknown[] = []): Promise<any[]> {
    if (this.pinned) return this.onPinned(async (c) => (await c.query(sql, params)).rows);
    const r = await tenantQuery(this.pool, this.tenant, sql, params);
    return r.rows;
  }
  /** Read query → replica pool (falls back to the write pool when no RO DSN).
   *  Use ONLY for pure, lag-tolerant SELECTs — never read-after-write. */
  private async qr(sql: string, params: unknown[] = []): Promise<any[]> {
    // Inside an open transaction the read runs on THAT connection. The replica
    // is a different server and cannot see rows this transaction has written
    // but not committed, so routing there mid-transaction would read a state
    // the caller has already moved past.
    if (this.pinned) return this.onPinned(async (c) => (await c.query(sql, params)).rows);
    // Falls back to the primary when the replica goes away MID-LIFE, not only
    // when it was already down at init — see tenantQueryRo.
    const r = await tenantQueryRo(this.roPool, this.pool, this.tenant, sql, params);
    return r.rows;
  }
  /**
   * A read of many rows. PostgreSQL joins the values of a column into one text, and this function splits it.
   * node-postgres makes one message and one parse for each row: 22 ms of processor time for 10,000 sessions, and
   * 11 ms with this read. The rows and their order are those of `qr`. `columns` names each column that the caller
   * reads. `primary` reads from the write pool.
   *
   * One aggregate reads the rows of `sql` in their order. Parts of 500 rows numbered each row, and sorted all of
   * them again: 11 ms of the 65 ms of the sessions with findings (2027-01-01, 10,120 rows).
   */
  private async qrWide(sql: string, params: unknown[], columns: WideColumns, { primary = false } = {}): Promise<any[]> {
    const run = (text: string) => (primary ? this.q(text, params) : this.qr(text, params));
    const names = Object.keys(columns);
    const texts = names.map((name) => `string_agg(COALESCE(${name}::text, E'\\x1e'), E'\\x1f') AS ${name}`);
    const [all] = await run(`SELECT ${texts.join(', ')}, count(*)::int AS wide_rows FROM (${sql}) t`);
    const count: number = all.wide_rows;
    if (count === 0) return [];
    const values = names.map((name): string[] => all[name].split('\x1f'));
    // A value that holds the separator gives its column too many values. The plain read then answers.
    if (values.some((column) => column.length !== count)) return run(sql);
    const read = names.map((name) => WIDE_VALUE[columns[name]]);
    return Array.from({ length: count }, (_, i) => {
      const row: Record<string, unknown> = {};
      for (let k = 0; k < names.length; k++) row[names[k]] = values[k][i] === '\x1e' ? null : read[k](values[k][i]);
      return row;
    });
  }
  private async one(sql: string, params: unknown[] = []): Promise<any> {
    return (await this.q(sql, params))[0];
  }
  /** Read single-row → replica pool (falls back to write pool when no RO DSN).
   *  Use ONLY for pure, lag-tolerant single-row SELECTs — never read-after-write. */
  private async oneRo(sql: string, params: unknown[] = []): Promise<any> {
    return (await this.qr(sql, params))[0];
  }
  private get t() { return this.tenant; }

  // ── metadata / items ──
  async setItem(item: MemoryItem): Promise<void> {
    // The session_metadata row stays: see writeItemRows.
    const resolved = !item.projectId && item.projectPath ? resolveProjectId(item.projectPath) : null;
    const projectId = item.projectId ?? (resolved && resolved.source !== 'ignored' ? resolved.id : '');
    const a = currentAuthor();
    const now = Date.now();
    await this.q(
      `INSERT INTO memory_metadata (tenant,id,source_type,title,project_path,project_id,content_preview,file_path,mtime,indexed_at,extra_json,author_sub,author_device)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (tenant,id,source_type) DO UPDATE SET
         title=excluded.title, project_path=excluded.project_path, project_id=excluded.project_id,
         content_preview=excluded.content_preview, file_path=excluded.file_path, mtime=excluded.mtime,
         indexed_at=excluded.indexed_at, extra_json=excluded.extra_json,
         author_sub=COALESCE(memory_metadata.author_sub, excluded.author_sub),
         author_device=COALESCE(memory_metadata.author_device, excluded.author_device)`,
      [this.t, item.id, item.sourceType, item.title, item.projectPath, projectId,
       item.contentPreview || '', item.filePath, intMs(item.mtime), now, JSON.stringify(item.extra || {}), a.sub, a.device],
    );
  }

  async setItems(items: MemoryItem[]): Promise<void> {
    if (items.length === 0) return;
    await this.tx((client) => this.writeItemRows(client, items));
  }

  private static COLS = 'id, source_type, title, project_path, project_id, content_preview, file_path, mtime, indexed_at, extra_json';

  /**
   * Escape LIKE/ILIKE metacharacters in a user-supplied filter.
   *
   * The value is already parameter-bound, so this is not an injection fix —
   * it is a correctness one. Unescaped, a project filter of `%` matches every
   * project and `_` matches any single character, so a filter silently returns
   * rows the user did not ask for. Postgres treats backslash as the default
   * LIKE escape, so escaping it plus % and _ is sufficient.
   */
  private static likeLiteral(s: string): string {
    return s.replace(/[\\%_]/g, (c) => `\\${c}`);
  }

  // Primary (not replica): getItem feeds write-path gatekeepers — needsUpdate
  // (re-index decision) and toolkit promote — where a stale row would cause
  // re-index churn or a wrong promote. Single-row fetch, so ~zero offload lost.
  async getItem(id: string, sourceType: SourceType): Promise<MemoryMetadataRow | null> {
    return (await this.one(`SELECT ${PgStore.COLS} FROM memory_metadata WHERE tenant=$1 AND id=$2 AND source_type=$3`, [this.t, id, sourceType])) || null;
  }
  async getItems(ids: readonly string[], sourceType: SourceType): Promise<Map<string, MemoryMetadataRow>> {
    if (ids.length === 0) return new Map();
    const rows: MemoryMetadataRow[] = await this.qr(
      `SELECT ${PgStore.COLS} FROM memory_metadata WHERE tenant=$1 AND source_type=$2 AND id = ANY($3)`, [this.t, sourceType, ids]);
    return new Map(rows.map((r) => [r.id, r]));
  }
  async listDiaryEntries(agent: string, limit: number): Promise<MemoryMetadataRow[]> {
    return this.qr(
      `SELECT ${PgStore.COLS} FROM memory_metadata
        WHERE tenant=$1 AND source_type='diary'
          AND regexp_replace(lower(extra_json::jsonb->>'agent'), '[^a-z0-9_-]', '_', 'g')=$2
        ORDER BY mtime DESC LIMIT $3`, [this.t, agent, limit]);
  }
  /**
   * Who owns this item.
   *
   * Server-side repair paths run with no author in context, so anything they
   * write is stamped NULL. Now that a NULL author fails closed on chunks, a
   * repair that rebuilt a member's chunks without their author would hide the
   * session from them. The parent row is the authority, so the repair reads it
   * and writes as that author. Not folded into `getItem`: its column list is
   * the shape every caller of that row already expects.
   */
  async itemAuthor(id: string, sourceType: SourceType): Promise<{ sub: string | null; device: string | null } | null> {
    const r = await this.one(
      `SELECT author_sub, author_device FROM memory_metadata WHERE tenant=$1 AND id=$2 AND source_type=$3`,
      [this.t, id, sourceType]);
    return r ? { sub: r.author_sub ?? null, device: r.author_device ?? null } : null;
  }

  async needsUpdate(id: string, sourceType: SourceType, currentMtime: number): Promise<boolean> {
    const existing = await this.getItem(id, sourceType);
    if (!existing) return true;
    if (existing.mtime < intMs(currentMtime)) return true;
    try {
      const extra = JSON.parse(existing.extra_json || '{}') as { metadataVersion?: number };
      const stored = typeof extra.metadataVersion === 'number' ? extra.metadataVersion : 0;
      if (stored < METADATA_VERSION) return true;
    } catch { return true; }
    return false;
  }

  async listItems(sourceType: SourceType, limit = 100, offset = 0, sinceMs?: number): Promise<MemoryMetadataRow[]> {
    // `sinceMs` is the free tier's list window (mtime >= floor); undefined keeps
    // the unwindowed query byte-identical for paid/self-host callers.
    const read = (sql: string, params: unknown[]) => (limit > WIDE_ROWS ? this.qrWide(sql, params, ITEM_COLUMNS) : this.qr(sql, params));
    if (sinceMs && Number.isFinite(sinceMs)) {
      return read(`SELECT ${PgStore.COLS} FROM memory_metadata WHERE tenant=$1 AND source_type=$2 AND mtime>=$3 ORDER BY mtime DESC LIMIT $4 OFFSET $5`, [this.t, sourceType, sinceMs, limit, offset]);
    }
    return read(`SELECT ${PgStore.COLS} FROM memory_metadata WHERE tenant=$1 AND source_type=$2 ORDER BY mtime DESC LIMIT $3 OFFSET $4`, [this.t, sourceType, limit, offset]);
  }

  async listToolkitItems(sourceTypes: readonly SourceType[], limit: number): Promise<ToolkitItemRow[]> {
    return this.qrWide(
      `SELECT id, source_type, name, tool, device, readonly, shared
         FROM toolkit_items WHERE tenant=$1 AND source_type = ANY($2) ORDER BY mtime DESC LIMIT $3`,
      [this.t, [...sourceTypes], limit], TOOLKIT_ITEM_COLUMNS) as Promise<ToolkitItemRow[]>;
  }

  async exportPage(sourceType: SourceType, projectId: string | null, offset: number, maxBytes: number): Promise<ExportPage> {
    // PostgreSQL writes the JSON of each row, so the server passes the text on and parses no row.
    // `upto` is the text up to and with a row, so a page always holds its first row.
    // One aggregate reads the rows in the order of the window: a group for each part sorted every row of the page again.
    const [page] = await this.qr(
      `SELECT string_agg(row_to_json((SELECT r FROM (SELECT ${PgStore.COLS}) r))::text || E'\\n', '')
                FILTER (WHERE $5::text IS NULL OR project_id = $5::text) AS text,
              count(*) FILTER (WHERE $5::text IS NULL OR project_id = $5::text)::int AS written,
              count(*)::int AS rows, COALESCE(sum(bytes), 0)::float8 AS bytes
         FROM (SELECT i.*, sum(bytes) OVER (ROWS UNBOUNDED PRECEDING) AS upto
                 FROM (SELECT ${PgStore.COLS}, ${ITEM_ROW_BYTES} + octet_length(extra_json) + octet_length(content_preview) AS bytes
                         FROM memory_metadata WHERE tenant=$1 AND source_type=$2 ORDER BY mtime DESC OFFSET $3) i) sized
        WHERE upto - bytes < $4`,
      [this.t, sourceType, offset, maxBytes, projectId]);
    return {
      parts: page.text ? linesInParts(page.text) : [],
      written: page.written,
      rows: page.rows,
      // The read ended at the limit, or at the last row.
      more: page.bytes >= maxBytes,
    };
  }

  async listItemsByProject(sourceType: SourceType, projectPath: string, limit = 10): Promise<MemoryMetadataRow[]> {
    return this.qr(`SELECT ${PgStore.COLS} FROM memory_metadata WHERE tenant=$1 AND source_type=$2 AND (project_path=$3 OR project_path LIKE $4) ORDER BY mtime DESC LIMIT $5`, [this.t, sourceType, projectPath, `${projectPath}%`, limit]);
  }

  async listItemsByProjectId(sourceType: SourceType | null, projectId: string, limit = 50): Promise<MemoryMetadataRow[]> {
    const where = sourceType ? `tenant=$1 AND source_type=$2 AND project_id=$3` : `tenant=$1 AND project_id=$2`;
    const params: unknown[] = sourceType ? [this.t, sourceType, projectId] : [this.t, projectId];
    let sql = `SELECT ${PgStore.COLS} FROM memory_metadata WHERE ${where} ORDER BY mtime DESC`;
    if (limit > 0) { sql += ` LIMIT $${params.length + 1}`; params.push(limit); }
    return this.qr(sql, params);
  }

  async listAllProjectIdPaths(): Promise<Ret<'listAllProjectIdPaths'>> {
    // The index idx_mm_project_overview gives the next project id and the newest row
    // of each project, so the cost follows the number of projects. A pass over
    // every row of a tenant with 10,000 sessions took 76 ms.
    return this.qr(
      `WITH RECURSIVE ids AS (
         (SELECT project_id FROM memory_metadata WHERE tenant=$1 AND project_id>'' ORDER BY project_id LIMIT 1)
         UNION ALL
         SELECT (SELECT m.project_id FROM memory_metadata m WHERE m.tenant=$1 AND m.project_id>ids.project_id ORDER BY m.project_id LIMIT 1)
           FROM ids WHERE ids.project_id IS NOT NULL
       )
       SELECT ids.project_id, newest.project_path FROM ids CROSS JOIN LATERAL (
         SELECT m.project_path FROM memory_metadata m
          WHERE m.tenant=$1 AND m.project_id=ids.project_id AND m.project_path<>'' ORDER BY m.mtime DESC LIMIT 1
       ) newest
       WHERE ids.project_id IS NOT NULL ORDER BY ids.project_id`, [this.t]) as any;
  }

  async listProjectsSummary(): Promise<Ret<'listProjectsSummary'>> {
    // The order of the aggregate is the order of idx_mm_project_overview, so one pass over
    // that index gives the counts and the paths with no sort and no block of the table.
    return this.qr(
      `SELECT project_id, COUNT(*)::int AS items, MAX(mtime) AS last_mtime,
              COALESCE((array_agg(project_path ORDER BY mtime DESC) FILTER (WHERE project_path<>''))[1], '') AS project_path
         FROM memory_metadata WHERE tenant=$1 AND project_id<>'' GROUP BY project_id ORDER BY last_mtime DESC`, [this.t]) as any;
  }

  async listAllSessionsForPrecompute(): Promise<Ret<'listAllSessionsForPrecompute'>> {
    const rows = await this.qrWide(`SELECT id, mtime, (extra_json::jsonb->>'tool') AS tool FROM memory_metadata WHERE tenant=$1 AND source_type='session' ORDER BY mtime DESC`, [this.t],
      { id: 'text', mtime: 'number', tool: 'text' });
    return rows.map(r => ({ id: r.id, mtime: r.mtime || 0, tool: r.tool || 'claude' })) as any;
  }

  async listAllSessionProjectPaths(): Promise<Ret<'listAllSessionProjectPaths'>> {
    return this.qr(`SELECT id, project_path FROM memory_metadata WHERE tenant=$1 AND source_type='session' AND project_path<>''`, [this.t]) as any;
  }

  async listSessionsModifiedSince(sinceMs: number, projectIdFilter?: string): Promise<Ret<'listSessionsModifiedSince'>> {
    const where: string[] = [`tenant=$1`, `source_type='session'`, `mtime>=$2`];
    const params: unknown[] = [this.t, sinceMs];
    if (projectIdFilter) {
      // Same typed-id vs bare-term logic as querySessionIndex: a scheme id
      // (`git:`, `ws:`, `path:`, `untracked:`) or privacy hash (`p_…`) is an
      // exact project_id match; a bare word is a substring across path+id.
      const f = projectIdFilter;
      if (f.includes(':') || /^p_/.test(f)) {
        params.push(f); where.push(`project_id=$${params.length}`);
      } else {
        params.push(`%${PgStore.likeLiteral(f)}%`); where.push(`(project_path ILIKE $${params.length} OR project_id ILIKE $${params.length})`);
      }
    }
    return this.qr(`SELECT id, mtime, project_path, project_id FROM memory_metadata WHERE ${where.join(' AND ')} ORDER BY mtime DESC`, params) as any;
  }

  async listAllSessionPaths(): Promise<Ret<'listAllSessionPaths'>> {
    return this.qr(`SELECT id, file_path FROM memory_metadata WHERE tenant=$1 AND source_type='session' AND file_path<>''`, [this.t]) as any;
  }

  async querySessionIndex(opts: Args<'querySessionIndex'>[0]): Promise<Ret<'querySessionIndex'>> {
    const where: string[] = [`tenant=$1`, `source_type='session'`];
    const params: unknown[] = [this.t];
    let byName = false;
    if (opts.projectIdFilter) {
      // A *typed* logical id (sidebar) contains a scheme colon (`path:`, `git:`,
      // `ws:`, `untracked:`) or is a privacy hash (`p_…`) → exact match. A bare
      // human term from the CLI/MCP (`chat-recall`, `acme`) is a substring →
      // match it against project_path AND project_id, case-insensitive. Exact
      // `project_id=` on a bare term matched nothing, which is why
      // `recall_recent project_filter:<name>` always came back empty and the MCP
      // mislabeled it as "no sessions on the server yet". Mirrors PgVectorStore
      // search's `-p` ILIKE behaviour so the feed and search agree.
      const f = opts.projectIdFilter;
      if (f.includes(':') || /^p_/.test(f)) {
        params.push(f); where.push(`project_id=$${params.length}`);
      } else {
        byName = true; params.push(`%${PgStore.likeLiteral(f)}%`); where.push(`(project_path ILIKE $${params.length} OR project_id ILIKE $${params.length})`);
      }
    }
    else if (!opts.includeUntracked) {
      // Mirror MemoryStore.querySessionIndex: hide only the genuine noise
      // buckets (PR-bot worktrees, /tmp scratch). Blanket-hiding 'path:%'
      // buried every synced session — hashed project paths (p_…) resolve to
      // path: ids by design.
      where.push(
        `project_id NOT LIKE 'path:%.claude-pr-bot' ` +
        `AND project_id NOT LIKE 'path:%/.claude-pr-bot/%' ` +
        `AND project_id NOT LIKE 'path:/tmp/%' ` +
        `AND project_id NOT LIKE 'path:/var/tmp/%'`,
      );
    }
    if (opts.toolFilter) {
      if (opts.toolFilter === 'claude') where.push(`((extra_json::jsonb->>'tool') IS NULL OR (extra_json::jsonb->>'tool')='claude')`);
      else { params.push(opts.toolFilter); where.push(`(extra_json::jsonb->>'tool')=$${params.length}`); }
    }
    if (opts.sinceMs && Number.isFinite(opts.sinceMs)) { params.push(opts.sinceMs); where.push(`mtime>=$${params.length}`); }
    const whereSQL = where.join(' AND ');
    const total = (await this.oneRo(`SELECT COUNT(*)::int AS n FROM memory_metadata WHERE ${whereSQL}`, params)).n;
    const page = `ORDER BY mtime DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    // A name matches few sessions, and the scan by time read the row of each session that it passed. The ids of the
    // page come from idx_mm_session_feed, and the table gives the rows of the page alone.
    const rows = await this.qr(byName
      ? `SELECT ${PgStore.COLS} FROM memory_metadata WHERE tenant=$1 AND source_type='session'
            AND id = ANY(ARRAY(SELECT id FROM memory_metadata WHERE ${whereSQL} ${page})) ORDER BY mtime DESC`
      : `SELECT ${PgStore.COLS} FROM memory_metadata WHERE ${whereSQL} ${page}`, [...params, opts.limit, opts.offset]);
    return { rows, total } as any;
  }

  async teamActivity(opts: { projectId?: string; author?: string; sinceMs?: number; limit?: number } = {}): Promise<Array<{ authorSub: string | null; projectId: string; sessions: number; lastMtime: number }>> {
    // RLS (app.viewer) filters memory_metadata to the viewer's visible sessions
    // (own + shared), so this rollup can never surface a private project. We
    // group by (author_sub, project_id) to answer "who did what, where".
    const where: string[] = [`tenant=$1`, `source_type='session'`];
    const params: unknown[] = [this.t];
    if (opts.projectId) { params.push(opts.projectId); where.push(`project_id=$${params.length}`); }
    if (opts.author) { params.push(opts.author); where.push(`author_sub=$${params.length}`); }
    if (opts.sinceMs && Number.isFinite(opts.sinceMs)) { params.push(opts.sinceMs); where.push(`mtime>=$${params.length}`); }
    let sql = `SELECT author_sub, project_id, COUNT(*)::int AS sessions, MAX(mtime) AS last_mtime
               FROM memory_metadata WHERE ${where.join(' AND ')}
               GROUP BY author_sub, project_id ORDER BY MAX(mtime) DESC`;
    if (opts.limit && opts.limit > 0) { params.push(opts.limit); sql += ` LIMIT $${params.length}`; }
    const rows = await this.qr(sql, params);
    return rows.map((r: any) => ({ authorSub: r.author_sub ?? null, projectId: r.project_id, sessions: r.sessions, lastMtime: Number(r.last_mtime) || 0 }));
  }

  // ── Collaborative tasks (Phase 3). Tenant-scoped, team-visible. ──
  private rowToTeamTask(r: any): TeamTask {
    const arr = (s: unknown): string[] => { try { const a = JSON.parse(typeof s === 'string' ? s : '[]'); return Array.isArray(a) ? a.map(String) : []; } catch { return []; } };
    return {
      id: r.id, projectId: r.project_id, title: r.title, description: r.description,
      status: r.status, assigneeSub: r.assignee_sub ?? null, createdBy: r.created_by,
      blocks: arr(r.blocks), blockedBy: arr(r.blocked_by),
      linkedSessionId: r.linked_session_id ?? null,
      linkedFindingId: r.linked_finding_id ?? null,
      linkedFindingIdentity: r.linked_finding_identity ?? null,
      closedReason: r.closed_reason ?? null,
      doneEvidence: pgJson(r.done_evidence_json, null),
      due: r.due != null ? Number(r.due) : null,
      createdAt: Number(r.created_at) || 0, updatedAt: Number(r.updated_at) || 0,
    };
  }

  async createTeamTask(input: CreateTeamTaskInput): Promise<TeamTask> {
    const id = 't_' + randomBytes(9).toString('hex');
    const now = Date.now();
    const [row] = await this.q(
      `INSERT INTO team_tasks (tenant,id,project_id,title,description,status,assignee_sub,created_by,blocks,blocked_by,linked_session_id,linked_finding_id,linked_finding_identity,due,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,'todo',$6,$7,'[]','[]',$8,$9,$10,$11,$12,$12) RETURNING *`,
      [this.t, id, input.projectId || '', input.title, input.description || '', input.assigneeSub ?? null, input.createdBy, input.linkedSessionId ?? null, input.linkedFindingId ?? null, input.linkedFindingIdentity ?? null, input.due ?? null, now],
    );
    return this.rowToTeamTask(row);
  }

  async setTeamTaskIdentities(items: ReadonlyArray<{ id: string; identity: string }>): Promise<void> {
    if (items.length === 0) return;
    await this.q(
      `UPDATE team_tasks t SET linked_finding_identity=v.identity, updated_at=$4
         FROM unnest($2::text[], $3::text[]) AS v(id, identity)
        WHERE t.tenant=$1 AND t.id=v.id`,
      [this.t, items.map((i) => i.id), items.map((i) => i.identity), Date.now()]);
  }

  async listTeamTasks(opts: { projectId?: string; project?: string; assigneeSub?: string; status?: TeamTask['status']; linkedSessionIds?: readonly string[]; limit?: number } = {}): Promise<TeamTask[]> {
    const where = ['tenant=$1']; const params: unknown[] = [this.t];
    if (opts.projectId) { params.push(opts.projectId); where.push(`project_id=$${params.length}`); }
    if (opts.assigneeSub) { params.push(opts.assigneeSub); where.push(`assignee_sub=$${params.length}`); }
    if (opts.status) { params.push(opts.status); where.push(`status=$${params.length}`); }
    if (opts.project) { params.push(opts.project); where.push(`(COALESCE(project_id, '')='' OR strpos(lower(project_id), lower($${params.length})) > 0)`); }
    if (opts.linkedSessionIds) { params.push(opts.linkedSessionIds); where.push(`linked_session_id = ANY($${params.length})`); }
    let order = 'updated_at DESC';
    if (opts.limit) { params.push(opts.limit); order = `(status IN ('done','rejected','closed')), updated_at DESC LIMIT $${params.length}`; }
    const rows = await this.qrWide(`SELECT * FROM team_tasks WHERE ${where.join(' AND ')} ORDER BY ${order}`, params, TASK_COLUMNS);
    return rows.map((r) => this.rowToTeamTask(r));
  }

  async teamTaskCounts(): Promise<TeamTaskCount[]> {
    const rows = await this.qr(
      `SELECT project_id, status, COALESCE(linked_finding_id, '') <> '' AS linked, COUNT(*)::int AS n
         FROM team_tasks WHERE tenant=$1 GROUP BY 1, 2, 3`, [this.t]);
    return rows.map((r: any) => ({ projectId: r.project_id, status: r.status, linked: r.linked, count: r.n }));
  }

  async getTeamTask(id: string, opts: { comments?: number } = {}): Promise<{ task: TeamTask; comments: TeamTaskComment[] } | null> {
    const t = await this.one(`SELECT * FROM team_tasks WHERE tenant=$1 AND id=$2`, [this.t, id]);
    if (!t) return null;
    if (opts.comments === 0) return { task: this.rowToTeamTask(t), comments: [] };
    // The newest comments, in the order in which people wrote them.
    const comments = (await this.qr(
      `SELECT * FROM (SELECT * FROM team_task_comments WHERE tenant=$1 AND task_id=$2 ORDER BY created_at DESC LIMIT $3) newest ORDER BY created_at ASC`,
      [this.t, id, opts.comments ?? null]))
      .map((c: any) => ({ id: c.id, taskId: c.task_id, authorSub: c.author_sub, body: c.body, createdAt: Number(c.created_at) || 0 }));
    return { task: this.rowToTeamTask(t), comments };
  }

  async updateTeamTask(id: string, patch: UpdateTeamTaskPatch): Promise<TeamTask | null> {
    const sets: string[] = []; const params: unknown[] = [this.t, id];
    const add = (col: string, val: unknown) => { params.push(val); sets.push(`${col}=$${params.length}`); };
    if (patch.title !== undefined) add('title', patch.title);
    if (patch.description !== undefined) add('description', patch.description);
    if (patch.status !== undefined) add('status', patch.status);
    if (patch.assigneeSub !== undefined) add('assignee_sub', patch.assigneeSub);
    if (patch.due !== undefined) add('due', patch.due);
    if (patch.blocks !== undefined) add('blocks', JSON.stringify(patch.blocks));
    if (patch.blockedBy !== undefined) add('blocked_by', JSON.stringify(patch.blockedBy));
    if (patch.linkedSessionId !== undefined) add('linked_session_id', patch.linkedSessionId);
    if (patch.linkedFindingId !== undefined) add('linked_finding_id', patch.linkedFindingId);
    if (patch.linkedFindingIdentity !== undefined) add('linked_finding_identity', patch.linkedFindingIdentity);
    if (patch.closedReason !== undefined) add('closed_reason', patch.closedReason);
    if (patch.doneEvidence !== undefined) {
      add('done_evidence_json', patch.doneEvidence === null ? null : JSON.stringify(patch.doneEvidence));
    }
    if (sets.length === 0) return (await this.getTeamTask(id))?.task ?? null;
    params.push(Date.now()); sets.push(`updated_at=$${params.length}`);
    const r = await this.q(`UPDATE team_tasks SET ${sets.join(', ')} WHERE tenant=$1 AND id=$2 RETURNING *`, params);
    return r[0] ? this.rowToTeamTask(r[0]) : null;
  }

  async teamTasksByFindingIds(ids?: string[]): Promise<TeamTask[]> {
    if (ids && ids.length === 0) return [];
    const rows = ids
      ? await this.qr(`SELECT * FROM team_tasks WHERE tenant=$1 AND linked_finding_id = ANY($2)`, [this.t, ids])
      : await this.qrWide(`SELECT * FROM team_tasks WHERE tenant=$1 AND linked_finding_id IS NOT NULL`, [this.t], TASK_COLUMNS);
    return rows.map((r) => this.rowToTeamTask(r));
  }

  async addTeamTaskComment(taskId: string, authorSub: string, body: string): Promise<TeamTaskComment | null> {
    const exists = await this.one(`SELECT 1 FROM team_tasks WHERE tenant=$1 AND id=$2`, [this.t, taskId]);
    if (!exists) return null;
    const id = 'c_' + randomBytes(9).toString('hex');
    const now = Date.now();
    await this.q(`INSERT INTO team_task_comments (tenant,id,task_id,author_sub,body,created_at) VALUES ($1,$2,$3,$4,$5,$6)`,
      [this.t, id, taskId, authorSub, body, now]);
    return { id, taskId, authorSub, body, createdAt: now };
  }

  // ── Messages between running sessions ──

  private rowToLiveSession(r: any): LiveSession {
    return {
      sessionId: r.session_id, ownerSub: r.owner_sub, label: r.label ?? null,
      parentSession: r.parent_session ?? null, cwd: r.cwd ?? null, doing: r.doing ?? null,
      state: r.state, lastEvent: r.last_event ?? null,
      startedAt: Number(r.started_at) || 0, updatedAt: Number(r.updated_at) || 0,
      lastSeen: r.last_seen != null ? Number(r.last_seen) : null,
      unread: Number(r.unread) || 0,
      processKind: r.process_kind ?? null,
      pid: r.pid != null ? Number(r.pid) : null,
      project: r.project ?? null,
      pane: r.pane ?? null,
      stoppedAt: r.stopped_at != null ? Number(r.stopped_at) : null,
    };
  }

  private rowToSessionMessage(r: any): SessionMessage {
    return {
      id: r.id, fromSession: r.from_session ?? null, toSession: r.to_session, body: r.body,
      replyTo: r.reply_to ?? null, createdAt: Number(r.created_at) || 0,
      deliveredAt: r.delivered_at != null ? Number(r.delivered_at) : null,
      kind: isMessageKind(r.kind) ? r.kind : DEFAULT_MESSAGE_KIND,
      topic: r.topic ?? null,
      // A row from before threads names itself as the first message of its thread.
      threadId: r.thread_id ?? r.id,
      answeredAt: r.answered_at != null ? Number(r.answered_at) : null,
      answeredBy: r.answered_by ?? null,
    };
  }

  /** The unread count is part of every session row a caller reads. */
  private static readonly LIVE_SESSION_COLUMNS = `s.*, (
      SELECT COUNT(*) FROM session_messages m
       WHERE m.tenant = s.tenant AND m.owner_sub = s.owner_sub
         AND m.to_session = s.session_id AND m.delivered_at IS NULL
    )::int AS unread`;

  async upsertLiveSession(u: LiveSessionUpdate): Promise<LiveSession> {
    const now = Date.now();
    // A null parameter keeps the stored value; an empty label or parent clears it.
    // The WHERE on the conflict branch keeps one person's row out of reach of
    // another, so a guessed session id cannot be taken over.
    const rows = await this.q(
      `INSERT INTO live_sessions (tenant,session_id,owner_sub,label,parent_session,cwd,state,last_event,started_at,updated_at,doing,process_kind,pid,project,pane)
       VALUES ($1,$2,$3,NULLIF($4,''),NULLIF($5,''),$6,COALESCE($7,'idle'),$8,$9,$9,NULLIF($10,''),$11,$12,NULLIF($13,''),$14)
       ON CONFLICT (tenant, session_id) DO UPDATE SET
         label          = CASE WHEN $4::text IS NULL THEN live_sessions.label ELSE NULLIF($4,'') END,
         parent_session = CASE WHEN $5::text IS NULL THEN live_sessions.parent_session ELSE NULLIF($5,'') END,
         cwd            = COALESCE($6, live_sessions.cwd),
         -- A report with no state from a session that a reboot stopped says that it is open again.
         state          = COALESCE($7, CASE WHEN live_sessions.stopped_at IS NULL THEN live_sessions.state ELSE 'idle' END),
         last_event     = COALESCE($8, live_sessions.last_event),
         doing          = CASE WHEN $10::text IS NULL THEN live_sessions.doing ELSE NULLIF($10,'') END,
         process_kind   = CASE WHEN $11::text IS NULL THEN live_sessions.process_kind
                               WHEN live_sessions.process_kind = 'tui' AND $11 <> 'tui' THEN live_sessions.process_kind
                               ELSE $11 END,
         pid            = COALESCE($12, live_sessions.pid),
         project        = CASE WHEN $13::text IS NULL THEN live_sessions.project ELSE NULLIF($13,'') END,
         pane           = COALESCE($14, live_sessions.pane),
         stopped_at     = NULL,
         updated_at     = $9
       WHERE live_sessions.owner_sub = excluded.owner_sub
       RETURNING session_id`,
      [this.t, u.sessionId, u.ownerSub, u.label ?? null, u.parentSession ?? null, u.cwd ?? null,
        u.state ?? null, u.lastEvent ?? null, now, u.doing ?? null, u.processKind ?? null, u.pid ?? null, u.project ?? null,
        u.pane ?? null],
    );
    if (!rows[0]) throw new SessionOwnedElsewhereError(u.sessionId);
    return (await this.getLiveSession(u.ownerSub, u.sessionId))!;
  }

  async stopLiveSessions(ownerSub: string, sessionIds: readonly string[]): Promise<number> {
    if (!sessionIds.length) return 0;
    const rows = await this.q(
      `UPDATE live_sessions SET state='ended', last_event='SessionStopped', stopped_at=$4, updated_at=$4
        WHERE tenant=$1 AND owner_sub=$2 AND session_id = ANY($3) RETURNING session_id`,
      [this.t, ownerSub, sessionIds, Date.now()]);
    return rows.length;
  }

  async reopenLiveSessions(ownerSub: string, sessionIds: readonly string[]): Promise<number> {
    if (!sessionIds.length) return 0;
    const rows = await this.q(
      `UPDATE live_sessions SET state='idle', last_event='SessionStart', stopped_at=NULL, updated_at=$4
        WHERE tenant=$1 AND owner_sub=$2 AND session_id = ANY($3) AND stopped_at IS NOT NULL RETURNING session_id`,
      [this.t, ownerSub, sessionIds, Date.now()]);
    return rows.length;
  }

  async getLiveSession(ownerSub: string, sessionId: string): Promise<LiveSession | null> {
    const r = await this.one(
      `SELECT ${PgStore.LIVE_SESSION_COLUMNS} FROM live_sessions s
        WHERE s.tenant=$1 AND s.owner_sub=$2 AND s.session_id=$3`,
      [this.t, ownerSub, sessionId]);
    return r ? this.rowToLiveSession(r) : null;
  }

  async getLiveSessions(ownerSub: string, sessionIds: readonly string[]): Promise<Map<string, LiveSession>> {
    const ids = [...new Set(sessionIds)];
    if (ids.length === 0) return new Map();
    const rows = await this.q(
      `SELECT ${PgStore.LIVE_SESSION_COLUMNS} FROM live_sessions s
        WHERE s.tenant=$1 AND s.owner_sub=$2 AND s.session_id = ANY($3)`,
      [this.t, ownerSub, ids]);
    return new Map(rows.map((r) => [r.session_id as string, this.rowToLiveSession(r)]));
  }

  async listLiveSessions(
    ownerSub: string,
    opts: { parentSession?: string; includeEnded?: boolean; stoppedSince?: number; limit?: number } = {},
  ): Promise<LiveSession[]> {
    const where = ['s.tenant=$1', 's.owner_sub=$2']; const params: unknown[] = [this.t, ownerSub];
    if (opts.parentSession) { params.push(opts.parentSession); where.push(`s.parent_session=$${params.length}`); }
    if (opts.stoppedSince !== undefined) { params.push(opts.stoppedSince); where.push(`s.stopped_at >= $${params.length}`); }
    else if (!opts.includeEnded) where.push(`s.state <> 'ended'`);
    params.push(Math.max(1, Math.min(500, opts.limit ?? 100)));
    const rows = await this.q(
      `SELECT ${PgStore.LIVE_SESSION_COLUMNS} FROM live_sessions s
        WHERE ${where.join(' AND ')} ORDER BY s.updated_at DESC LIMIT $${params.length}`, params);
    return rows.map((r) => this.rowToLiveSession(r));
  }

  async listEndedSessions(ownerSub: string, opts: EndedSessionsQuery): Promise<{ sessions: LiveSession[]; hasMore: boolean }> {
    const params: unknown[] = [this.t, ownerSub];
    const where = ['s.tenant=$1', 's.owner_sub=$2', `s.state='ended'`];
    if (opts.sinceMs) { params.push(opts.sinceMs); where.push(`s.updated_at >= $${params.length}`); }
    if (opts.project) {
      // A hook reports `owner/repo`; the id of the same project is `git:host/owner/repo`.
      params.push(opts.project);
      const p = `$${params.length}::text`;
      where.push(`(s.project = ${p} OR right(${p}, length(s.project) + 1) IN ('/' || s.project, ':' || s.project))`);
    }
    if (opts.tool === 'claude') where.push(`COALESCE(m.extra_json::jsonb->>'tool', 'claude') = 'claude'`);
    else if (opts.tool) { params.push(opts.tool); where.push(`m.extra_json::jsonb->>'tool' = $${params.length}`); }
    if (!opts.quiet) where.push(`(m.extra_json::jsonb->>'oneShot' IS DISTINCT FROM 'true' OR COALESCE(o.file_count, 0) > 0)`);
    params.push(opts.limit + 1, opts.offset);
    const rows = await this.q(
      `SELECT ${PgStore.LIVE_SESSION_COLUMNS} FROM live_sessions s
         JOIN memory_metadata m ON m.tenant = s.tenant AND m.id = s.session_id AND m.source_type = 'session'
         LEFT JOIN session_outcome_cache o ON o.tenant = s.tenant AND o.session_id = s.session_id
        WHERE ${where.join(' AND ')}
        ORDER BY s.updated_at DESC, s.session_id LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    return { sessions: rows.slice(0, opts.limit).map((r) => this.rowToLiveSession(r)), hasMore: rows.length > opts.limit };
  }

  async resolveLiveSessions(ownerSub: string, address: string): Promise<LiveSession[]> {
    if (isFolderAddress(address)) return this.resolveLiveSessionsInFolder(ownerSub, normalizeFolder(address));
    const exact = await this.getLiveSession(ownerSub, address);
    if (exact) return [exact];
    const byLabel = await this.q(
      `SELECT ${PgStore.LIVE_SESSION_COLUMNS} FROM live_sessions s
        WHERE s.tenant=$1 AND s.owner_sub=$2 AND s.label=$3 AND s.state <> 'ended'
        ORDER BY s.updated_at DESC`, [this.t, ownerSub, address]);
    if (byLabel.length) return byLabel.map((r) => this.rowToLiveSession(r));
    // A session id is 36 characters, so a unique leading part of it is accepted
    // the way git accepts a short commit hash.
    if (address.length < 8) return [];
    // The ids from the address up to the address and the last code point, in byte
    // order: idx_live_sessions_id_c gives these rows alone. text_ge and text_lt are
    // leakproof, so they are conditions of the index under the row policy.
    const byPrefix = await this.q(
      `SELECT ${PgStore.LIVE_SESSION_COLUMNS} FROM live_sessions s
        WHERE s.tenant=$1 AND s.owner_sub=$2 AND s.session_id COLLATE "C" >= $3 AND s.session_id COLLATE "C" < $4
        ORDER BY s.updated_at DESC LIMIT 2`, [this.t, ownerSub, address, address + '\u{10FFFF}']);
    return byPrefix.map((r) => this.rowToLiveSession(r));
  }

  async liveSessionLabelHolder(ownerSub: string, label: string, exceptSession: string): Promise<string | null> {
    const r = await this.one(
      `SELECT session_id FROM live_sessions
        WHERE tenant=$1 AND owner_sub=$2 AND label=$3 AND state <> 'ended' AND session_id <> $4 LIMIT 1`,
      [this.t, ownerSub, label, exceptSession]);
    return r ? r.session_id : null;
  }

  /**
   * The running sessions in one folder. A TUI that has no session yet answers
   * for its folder only while no session is there: once it creates one, that
   * session is the folder's address, and a send never has two candidates.
   * A TUI that stopped polling is gone, and so is its presence.
   */
  private async resolveLiveSessionsInFolder(ownerSub: string, folder: string): Promise<LiveSession[]> {
    const rows = await this.q(
      `SELECT ${PgStore.LIVE_SESSION_COLUMNS} FROM live_sessions s
        WHERE s.tenant=$1 AND s.owner_sub=$2 AND rtrim(s.cwd, '/\\') = $3 AND s.state <> 'ended'
        ORDER BY s.updated_at DESC`, [this.t, ownerSub, folder]);
    const sessions = rows.map((r) => this.rowToLiveSession(r));
    const real = sessions.filter((s) => !isPresenceSession(s.sessionId));
    if (real.length) return real;
    // Registration counts as the first poll: the TUI registers before its
    // first long-poll returns, and a message may arrive in between.
    const fresh = Date.now() - LIVE_SESSION_STALE_MS;
    const live = sessions.filter((s) => (s.lastSeen ?? s.updatedAt) >= fresh);
    // One window is one recipient. A TUI that loaded the plugin twice in one
    // process registers twice, and two presence rows for one pid would make
    // the folder answer "two sessions" to a send that has one window to reach.
    const byProcess = new Map<string, LiveSession>();
    for (const s of live) {
      if (s.pid == null) continue;
      const key = `${s.pid}\u0000${s.cwd ?? ''}`;
      const seen = byProcess.get(key);
      if (!seen || (s.lastSeen ?? s.updatedAt) > (seen.lastSeen ?? seen.updatedAt)) byProcess.set(key, s);
    }
    return live.filter((s) => s.pid == null || byProcess.get(`${s.pid}\u0000${s.cwd ?? ''}`) === s);
  }

  async sendSessionMessages(ownerSub: string, input: SendSessionMessagesInput): Promise<SessionMessage[]> {
    const now = Date.now();
    const out: SessionMessage[] = [];
    const kind = input.kind ?? DEFAULT_MESSAGE_KIND;
    await this.tx(async (c) => {
      // The message this one answers gives the thread and the topic, and is
      // marked answered when the sender is the one it was sent to.
      let thread: string | null = null;
      let topic = input.topic ?? null;
      let answers: string | null = null;
      if (input.replyTo) {
        const o = (await c.query(
          `SELECT id, to_session, thread_id, topic, answered_at FROM session_messages WHERE tenant=$1 AND owner_sub=$2 AND id=$3`,
          [this.t, ownerSub, input.replyTo])).rows[0];
        if (o) {
          thread = o.thread_id ?? o.id;
          topic = topic ?? o.topic ?? null;
          if (o.answered_at == null && input.fromSession && o.to_session === input.fromSession) answers = o.id;
        }
      }
      for (const to of input.toSessions) {
        const id = 'm_' + randomBytes(9).toString('hex');
        const r = await c.query(
          `INSERT INTO session_messages (tenant,id,owner_sub,from_session,to_session,body,reply_to,created_at,kind,topic,thread_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
          [this.t, id, ownerSub, input.fromSession, to, input.body, input.replyTo ?? null, now, kind, topic, thread ?? id]);
        out.push(this.rowToSessionMessage(r.rows[0]));
      }
      if (answers && out[0]) {
        await c.query(
          `UPDATE session_messages SET answered_at=$4, answered_by=$5
            WHERE tenant=$1 AND owner_sub=$2 AND id=$3 AND answered_at IS NULL`,
          [this.t, ownerSub, answers, now, out[0].id]);
      }
      // Messages and ended sessions older than 30 days are of no use to a
      // running session, and without this both tables only grow.
      const cutoff = now - 30 * 24 * 3600_000;
      await c.query(`DELETE FROM session_messages WHERE tenant=$1 AND owner_sub=$2 AND created_at < $3`, [this.t, ownerSub, cutoff]);
      await c.query(`DELETE FROM live_sessions WHERE tenant=$1 AND owner_sub=$2 AND state='ended' AND updated_at < $3`, [this.t, ownerSub, cutoff]);
    });
    return out;
  }

  async listOpenAsks(ownerSub: string, opts: { sinceMs?: number; limit?: number } = {}): Promise<SessionMessage[]> {
    const since = Date.now() - (opts.sinceMs ?? 7 * 24 * 3600_000);
    const rows = await this.q(
      `SELECT * FROM session_messages
        WHERE tenant=$1 AND owner_sub=$2 AND kind IN ('ask','blocked') AND answered_at IS NULL AND created_at >= $3
        ORDER BY created_at DESC, id DESC LIMIT $4`,
      [this.t, ownerSub, since, Math.max(1, Math.min(500, opts.limit ?? 200))]);
    return rows.map((r) => this.rowToSessionMessage(r));
  }

  async listThread(ownerSub: string, threadId: string, limit = 100): Promise<SessionMessage[]> {
    const rows = await this.q(
      `SELECT * FROM session_messages
        WHERE tenant=$1 AND owner_sub=$2
          AND (thread_id=$3 OR id=$3 OR from_session=$3 OR to_session=$3)
        ORDER BY created_at, id LIMIT $4`,
      [this.t, ownerSub, threadId, Math.max(1, Math.min(500, limit))]);
    return rows.map((r) => this.rowToSessionMessage(r));
  }

  async takeSessionMessages(ownerSub: string, sessionId: string, limit = 50, leaseMs = 60_000): Promise<SessionMessage[]> {
    // A take only leases. The hook acknowledges after it has written the
    // messages out: a hook that hit its time limit after the server answered
    // lost every message in that answer while they were marked received.
    // SKIP LOCKED: two hook processes of one session that poll at the same
    // moment never lease the same message.
    const now = Date.now();
    const rows = await this.q(
      `UPDATE session_messages SET leased_until=$5
        WHERE tenant=$1 AND id IN (
          SELECT id FROM session_messages
           WHERE tenant=$1 AND owner_sub=$2 AND to_session=$3 AND delivered_at IS NULL
             AND (leased_until IS NULL OR leased_until <= $4)
           ORDER BY created_at LIMIT $6 FOR UPDATE SKIP LOCKED)
        RETURNING *`,
      [this.t, ownerSub, sessionId, now, now + Math.max(1, leaseMs), Math.max(1, Math.min(200, limit))]);
    return rows.map((r) => this.rowToSessionMessage(r)).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  async touchLiveSession(ownerSub: string, sessionId: string): Promise<LiveSession['state'] | null> {
    const r = await this.one(
      `UPDATE live_sessions SET last_seen=$4 WHERE tenant=$1 AND owner_sub=$2 AND session_id=$3 RETURNING state`,
      [this.t, ownerSub, sessionId, Date.now()]);
    return r ? r.state : null;
  }

  async ackSessionMessages(ownerSub: string, sessionId: string, ids: string[]): Promise<number> {
    if (!ids.length) return 0;
    const rows = await this.q(
      `UPDATE session_messages SET delivered_at=$5
        WHERE tenant=$1 AND owner_sub=$2 AND to_session=$3 AND id = ANY($4) AND delivered_at IS NULL
        RETURNING id`,
      [this.t, ownerSub, sessionId, ids, Date.now()]);
    return rows.length;
  }

  async listSessionMessages(ownerSub: string, sessionId: string, limit = 50): Promise<SessionMessage[]> {
    const rows = await this.q(
      `SELECT * FROM session_messages
        WHERE tenant=$1 AND owner_sub=$2 AND (to_session=$3 OR from_session=$3)
        ORDER BY created_at DESC, id DESC LIMIT $4`,
      [this.t, ownerSub, sessionId, Math.max(1, Math.min(500, limit))]);
    return rows.map((r) => this.rowToSessionMessage(r));
  }

  async getStats(): Promise<Ret<'getStats'>> {
    const rows = await this.qr(`SELECT source_type, SUM(items)::int AS count FROM item_totals WHERE tenant=$1 GROUP BY source_type HAVING SUM(items) > 0`, [this.t]);
    const out: Record<string, number> = {};
    for (const r of rows) out[r.source_type] = r.count;
    return out as any;
  }

  async clearSourceType(sourceType: SourceType): Promise<void> {
    await this.q(`DELETE FROM memory_metadata WHERE tenant=$1 AND source_type=$2`, [this.t, sourceType]);
    await this.q(`DELETE FROM memory_links WHERE tenant=$1 AND (source_type=$2 OR target_type=$2)`, [this.t, sourceType]);
  }

  async deleteItem(id: string, sourceType: SourceType): Promise<void> {
    await this.q(`DELETE FROM memory_metadata WHERE tenant=$1 AND id=$2 AND source_type=$3`, [this.t, id, sourceType]);
    await this.q(`DELETE FROM memory_links WHERE tenant=$1 AND ((source_type=$2 AND source_id=$3) OR (target_type=$2 AND target_id=$3))`, [this.t, sourceType, id]);
    if (sourceType === 'session') await this.q(`DELETE FROM session_metadata WHERE tenant=$1 AND session_id=$2`, [this.t, id]);
  }

  async updateItemProjectPath(id: string, sourceType: SourceType, projectPath: string): Promise<boolean> {
    const a = currentAuthor();
    // Claims a NULL-author row; see writeTouchMtime.
    const r = await tenantQuery(this.pool, this.tenant,
      `UPDATE memory_metadata SET project_path=$4,
              author_sub=COALESCE(author_sub, $5), author_device=COALESCE(author_device, $6)
        WHERE tenant=$1 AND id=$2 AND source_type=$3`,
      [this.t, id, sourceType, projectPath, a.sub, a.device]);
    return r.rowCount > 0;
  }

  // ── links ──
  // memory_links has a RESTRICTIVE author_visibility SELECT policy (a link is
  // visible only when BOTH endpoints are). The write is a two-endpoint ON CONFLICT
  // upsert, and a link's TARGET (a plan/task/claude_md/sibling) may not be visible
  // to the writing member at write time (e.g. its memory_metadata row isn't in this
  // sync batch) — the conflict-check then fail-closes the whole sync on
  // author_visibility. memory_links carries NO author-write-guard, so run the write
  // UNRESTRICTED; reads keep the member's viewer and stay gated. See runUnrestricted.
  async addLink(link: MemoryLink): Promise<void> {
    await runUnrestricted(() => this.q(
      `INSERT INTO memory_links (tenant,source_type,source_id,target_type,target_id,link_type,confidence,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (tenant,source_type,source_id,target_type,target_id,link_type) DO UPDATE SET confidence=excluded.confidence, created_at=excluded.created_at`,
      [this.t, link.sourceType, link.sourceId, link.targetType, link.targetId, link.linkType, link.confidence, Date.now()],
    ));
  }
  async addLinks(links: MemoryLink[]): Promise<void> {
    if (links.length === 0) return;
    // Unrestricted write — see addLink.
    await runUnrestricted(() => this.tx((client) => this.writeLinkRows(client, links)));
  }
  async getLinksFrom(sourceType: SourceType, sourceId: string): Promise<MemoryLinkRow[]> {
    return this.qr(`SELECT * FROM memory_links WHERE tenant=$1 AND source_type=$2 AND source_id=$3`, [this.t, sourceType, sourceId]);
  }
  async getLinksTo(targetType: SourceType, targetId: string): Promise<MemoryLinkRow[]> {
    return this.qr(`SELECT * FROM memory_links WHERE tenant=$1 AND target_type=$2 AND target_id=$3`, [this.t, targetType, targetId]);
  }
  async getAllLinks(sourceType: SourceType, itemId: string): Promise<MemoryLinkRow[]> {
    return this.qr(`SELECT * FROM memory_links WHERE tenant=$1 AND ((source_type=$2 AND source_id=$3) OR (target_type=$2 AND target_id=$3))`, [this.t, sourceType, itemId]);
  }
  async getLinkCount(): Promise<number> {
    return (await this.oneRo(`SELECT COUNT(*)::int AS count FROM memory_links WHERE tenant=$1`, [this.t])).count;
  }

  // ── content cache ──
  //
  // #11: the body of an envelope is bulk storage, not queryable data. When an
  // object store is configured, the bytes go to the bucket and the row keeps
  // only the key, the digest and the size, with `content_json` set to ''. Rows
  // written before a bucket existed, and every row on a deployment that has
  // none, keep the body in Postgres. `readCachedBody` reads either shape, so
  // the two forms coexist during and after a move.
  async getCachedContent(id: string, sourceType: string, mtime: number): Promise<string | null> {
    const row = await this.one(`SELECT content_json, object_key FROM content_cache WHERE tenant=$1 AND id=$2 AND source_type=$3 AND mtime>=$4`, [this.t, id, sourceType, intMs(mtime)]);
    if (!row) return null;
    const base = await readCachedBody(row);
    if (base === null || sourceType !== 'session') return base;
    return mergeEnvelopeWithTails(base, (await this.tailBodies([id])).get(id) ?? []);
  }
  async getCachedContentStale(id: string, sourceType: string): Promise<{ content: string; mtime: number } | null> {
    const row = await this.one(`SELECT content_json, object_key, mtime FROM content_cache WHERE tenant=$1 AND id=$2 AND source_type=$3`, [this.t, id, sourceType]);
    if (!row) return null;
    const base = (await readCachedBody(row)) ?? '';
    const content = sourceType === 'session' && base ? mergeEnvelopeWithTails(base, (await this.tailBodies([id])).get(id) ?? []) : base;
    return { content, mtime: Number(row.mtime) };
  }

  /**
   * One page of a session's messages, from its base and segments. Every row
   * carries its message count, so the rows that cover the window are chosen from
   * the counts and only their bodies are read. A session that has a row with no
   * count (written before the column) is read whole, as before. `minMtime` keeps a
   * row that is older out.
   */
  async getSessionPage(id: string, opts: { offset: number; limit: number; minMtime?: number }): Promise<EnvelopePage | null> {
    const baseRow = await this.one(
      `SELECT mtime, msg_count FROM content_cache WHERE tenant=$1 AND id=$2 AND source_type='session' AND mtime>=$3`,
      [this.t, id, intMs(opts.minMtime ?? 0)]);
    if (!baseRow) return null;
    const tailRows = await runUnrestricted(() => this.q(
      `SELECT id, msg_count FROM content_cache WHERE tenant=$1 AND ${tailOfSession(2)} ORDER BY id COLLATE "C"`,
      [this.t, ...tailRange(id)]));
    const counts = [Number(baseRow.msg_count), ...tailRows.map((r: any) => Number(r.msg_count))];
    if (counts.some((c) => c < 0)) return this.getSessionPageWhole(id, opts, Number(baseRow.mtime));

    const plan = planPageRead(counts, opts.offset, opts.limit);
    const total = counts.reduce((n, c) => n + c, 0);
    // The base always, for its version and its subagents: after a compaction it holds no messages.
    const wanted = new Set<number>([0, ...plan.map((p) => p.part)]);
    const ids = [...wanted].map((part) => (part === 0 ? id : tailRows[part - 1].id as string));
    const rows = await runUnrestricted(() => this.q(
      `SELECT id, source_type, content_json, object_key FROM content_cache
        WHERE tenant=$1 AND id = ANY($2) AND source_type IN ('session', $3)`,
      [this.t, ids, TAIL_SOURCE_TYPE]));
    const bodies = new Map<string, string | null>();
    await Promise.all(rows.map(async (r: any) => { bodies.set(r.id as string, await readCachedBody(r)); }));
    const baseBody = bodies.get(id);
    if (!baseBody) return null;
    let env: { v?: number; messages?: unknown[]; subagents?: unknown[] };
    try { env = JSON.parse(baseBody); } catch { return null; }
    if (!env || !Array.isArray(env.messages)) return null;
    const messages: unknown[] = [];
    for (const { part, from, to } of plan) {
      let list: unknown[];
      if (part === 0) list = env.messages;
      else {
        const body = bodies.get(tailRows[part - 1].id as string);
        if (!body) return this.getSessionPageWhole(id, opts, Number(baseRow.mtime));
        try { list = (JSON.parse(body) as TailBody).messages; } catch { return this.getSessionPageWhole(id, opts, Number(baseRow.mtime)); }
      }
      for (let i = from; i < to; i++) messages.push(list[i]);
    }
    return { v: env.v, total, messages, subagents: env.subagents ?? [], mtime: Number(baseRow.mtime) };
  }

  async visitSessionMessages(id: string, visit: (messages: unknown[]) => void): Promise<boolean> {
    const row = await this.one(
      `SELECT content_json, object_key FROM content_cache WHERE tenant=$1 AND id=$2 AND source_type='session'`, [this.t, id]);
    const base = row ? messagesOf(await readCachedBody(row)) : null;
    if (!base) return false;
    visit(base);
    for await (const body of this.sessionTailBodies(id)) {
      const messages = messagesOf(body);
      if (!messages) return true;
      visit(messages);
    }
    return true;
  }

  /** The page of a session whose rows are not all counted: base and segments are read and parsed whole. */
  private async getSessionPageWhole(id: string, opts: { offset: number; limit: number }, mtime: number): Promise<EnvelopePage | null> {
    const row = await this.one(
      `SELECT content_json, object_key FROM content_cache WHERE tenant=$1 AND id=$2 AND source_type='session'`, [this.t, id]);
    if (!row) return null;
    const base = await readCachedBody(row);
    if (!base) return null;
    return pageEnvelope(base, (await this.tailBodies([id])).get(id) ?? [], opts.offset, opts.limit, mtime);
  }

  /**
   * The bodies of the tail segments of these sessions, in sequence order.
   *
   * A segment row is invisible to a member (its id is not the id of a
   * `memory_metadata` row), so the read runs unrestricted. Every caller has found
   * the base row of the session through the member's own view first.
   */
  private async tailBodies(sessionIds: string[]): Promise<Map<string, Array<{ seq: number; body: string }>>> {
    const out = new Map<string, Array<{ seq: number; body: string }>>();
    const ids = [...new Set(sessionIds.filter(Boolean))];
    if (ids.length === 0) return out;
    const rows = await runUnrestricted(() => this.q(
      `SELECT c.id, c.content_json, c.object_key FROM ${TAIL_SESSIONS}
         JOIN content_cache c ON ${TAIL_IN_RANGE} ORDER BY c.id COLLATE "C"`,
      [this.t, ...tailRanges(ids)]));
    const bodies = await Promise.all(rows.map((r: any) => readCachedBody(r)));
    rows.forEach((r: any, i: number) => {
      const parsed = parseTailRowId(r.id);
      if (!parsed || bodies[i] === null) return;
      const list = out.get(parsed.sessionId) ?? [];
      list.push({ seq: parsed.seq, body: bodies[i] as string });
      out.set(parsed.sessionId, list);
    });
    return out;
  }

  /**
   * Where each session's appended tail ends: the sequence number, the byte offset
   * and the last line of its newest segment. It reads one small body for each
   * session and never the stored envelope. A session with no segment has no entry.
   */
  async getSessionTailStates(sessionIds: string[]): Promise<Map<string, TailState>> {
    const out = new Map<string, TailState>();
    const ids = [...new Set(sessionIds.filter(Boolean))];
    if (ids.length === 0) return out;
    const rows = await runUnrestricted(() => this.q(
      `SELECT t.id, t.content_json, t.object_key FROM ${TAIL_SESSIONS}
        CROSS JOIN LATERAL (
          SELECT c.id, c.content_json, c.object_key FROM content_cache c
           WHERE ${TAIL_IN_RANGE} ORDER BY c.id COLLATE "C" DESC LIMIT 1) t`,
      [this.t, ...tailRanges(ids)]));
    const bodies = await Promise.all(rows.map((r: any) => readCachedBody(r)));
    rows.forEach((r: any, i: number) => {
      const parsed = parseTailRowId(r.id);
      const state = parsed && bodies[i] !== null ? tailStateOf(parsed.seq, bodies[i] as string) : null;
      if (parsed && state) out.set(parsed.sessionId, state);
    });
    return out;
  }

  /**
   * Give sessions that have no tail state one, from the end of their stored
   * envelope: the text is read and its last bytes are looked at, and nothing is
   * parsed or rewritten. One session at a time, so one envelope is in memory.
   * A session whose envelope does not end the way an envelope does gets no entry.
   */
  async seedSessionTailStates(sessionIds: string[], version = 6): Promise<Map<string, TailState>> {
    const out = new Map<string, TailState>();
    for (const id of [...new Set(sessionIds.filter(Boolean))]) {
      const row = await this.one(
        `SELECT content_json, object_key, mtime FROM content_cache WHERE tenant=$1 AND id=$2 AND source_type='session'`, [this.t, id]);
      if (!row) continue;
      let base = await readCachedBody(row);
      if (base && !peekEnvelopeTail(base)) base = await this.splitLegacyRebuild(id, Number(row.mtime), base);
      const peek = base ? peekEnvelopeTail(base) : null;
      if (!peek) continue;
      await this.appendSessionTails([{ sessionId: id, seq: 0, mtime: Number(row.mtime), tail: markerTail(version, peek.o, peek.lastLine) }]);
      out.set(id, { seq: 0, o: peek.o, lastLine: peek.lastLine, bytes: 0 });
    }
    return out;
  }

  /**
   * Write tail segments. Each one costs what its tail costs: the body goes through
   * the same object-store path as an envelope, and no stored envelope is read.
   */
  async appendSessionTails(rows: Array<{ sessionId: string; seq: number; mtime: number; tail: TailBody }>): Promise<void> {
    if (rows.length === 0) return;
    await runUnrestricted(() => this.tx((client) => this.writeSessionTails(client, rows)));
  }

  /**
   * A stored row that still holds a staged rebuild in a `rebuild` field (written
   * before issue #53) loses the field, cut off with string operations. The base
   * keeps the stored envelope. The appends of that rebuild then get
   * full_resync_needed, and the collector stages it again as rows of
   * `<session>~r`, whose head is at most one request. Returns the new base text,
   * or the old one when the row has no field.
   */
  private async splitLegacyRebuild(sessionId: string, mtime: number, base: string): Promise<string> {
    const split = splitInRowRebuild(base);
    const scan = split ? scanEnvelopeText(split.stored) : null;
    if (!split || !scan) return base;
    await runUnrestricted(() => this.tx(async (client: any) => withViewerOn(client, async () => {
      await this.lockSessionTails(client, [sessionId]);
      await this.writeCachedContent(client, [{ id: sessionId, sourceType: 'session', mtime, content: split.stored, messageCount: scan.messages }]);
    })));
    console.warn(`[store] session ${sessionId}: dropped its in-row rebuild (${split.rebuild.length} bytes); the collector stages it again`);
    return split.stored;
  }

  async sessionContentBytesMany(ids: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const list = [...new Set(ids.filter(Boolean))];
    if (list.length === 0) return out;
    const rows = await this.q(
      `SELECT id, CASE WHEN object_key <> '' THEN content_bytes ELSE octet_length(content_json) END AS bytes
         FROM content_cache WHERE tenant=$1 AND source_type='session' AND id = ANY($2)`,
      [this.t, list]);
    for (const r of rows) out.set(r.id as string, Number(r.bytes));
    return out;
  }

  async sessionMessageCounts(ids: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const list = [...new Set(ids.filter(Boolean))];
    if (list.length === 0) return out;
    // A counted row gives no body: a body up to 4 MB waits in its row for its move.
    const uncounted = `CASE WHEN msg_count < 0 THEN content_json ELSE '' END AS content_json`;
    const bases = await this.q(
      `SELECT id, msg_count, ${uncounted}, object_key,
              CASE WHEN object_key <> '' THEN content_bytes ELSE octet_length(content_json) END AS bytes
         FROM content_cache WHERE tenant=$1 AND source_type='session' AND id = ANY($2)`,
      [this.t, list]);
    const tails = await runUnrestricted(() => this.q(
      `SELECT s.sid, c.id, c.msg_count, ${uncounted}, c.object_key FROM ${TAIL_SESSIONS}
         JOIN content_cache c ON ${TAIL_IN_RANGE}`,
      [this.t, ...tailRanges(list)]));
    const countOf = async (row: any, bytes: number): Promise<number> => {
      if (Number(row.msg_count) >= 0) return Number(row.msg_count);
      const body = await readCachedBody(row);
      if (!body) return 0;
      if (bytes <= INGEST_PARSE_MAX_BYTES) {
        try { const env = JSON.parse(body) as { messages?: unknown[] }; return Array.isArray(env.messages) ? env.messages.length : 0; } catch { return 0; }
      }
      return scanEnvelopeText(body)?.messages ?? 0;
    };
    for (const b of bases) {
      let n = await countOf(b, Number(b.bytes));
      for (const t of tails) if (t.sid === b.id) n += await countOf(t, 0);
      out.set(b.id as string, n);
    }
    return out;
  }

  async dropSessionRebuild(sessionIds: string[], staged = rebuildTailId): Promise<void> {
    const rids = [...new Set(sessionIds.filter(Boolean))].map((id) => staged(id));
    if (rids.length === 0) return;
    await runUnrestricted(() => this.tx(async (client: any) => {
      await this.lockSessionTails(client, rids);
      const dead = await this.deleteSessionTails(client, rids);
      if (dead.length > 0) await this.deleteObjectsAfterCommit(dead);
    }));
  }

  async promoteSessionRebuild(sessionId: string, mtime: number, staged = rebuildTailId): Promise<{ promoted: boolean; storedCount: number; rebuiltCount: number } | null> {
    const rid = staged(sessionId);
    const rows = await runUnrestricted(() => this.q(
      `SELECT id, msg_count FROM content_cache WHERE tenant=$1 AND ${tailOfSession(2)} ORDER BY id COLLATE "C"`,
      [this.t, ...tailRange(rid)]));
    if (rows.length === 0 || rows[0].id !== tailRowId(rid, 0)) return null;
    const rebuiltCount = rows.reduce((n: number, r: any) => n + Math.max(0, Number(r.msg_count)), 0);
    const storedCount = (await this.sessionMessageCounts([sessionId])).get(sessionId) ?? 0;
    if (rebuiltCount < storedCount) {
      await this.dropSessionRebuild([sessionId], staged);
      return { promoted: false, storedCount, rebuiltCount };
    }
    await runUnrestricted(() => this.tx(async (client: any) => withViewerOn(client, async () => {
      await this.lockSessionTails(client, [sessionId, rid]);
      const prev = await client.query(
        `SELECT object_key FROM content_cache WHERE tenant=$1 AND id=$2 AND source_type='session'`, [this.t, sessionId]);
      // The head row becomes the base: its body (or the key of its object) moves, with no read.
      await client.query(
        `UPDATE content_cache b
            SET content_json=h.content_json, object_key=h.object_key, content_hash=h.content_hash,
                content_bytes=h.content_bytes, msg_count=h.msg_count, mtime=GREATEST(b.mtime, $4)
           FROM content_cache h
          WHERE b.tenant=$1 AND b.id=$2 AND b.source_type='session'
            AND h.tenant=$1 AND h.id=$3 AND h.source_type=$5`,
        [this.t, sessionId, tailRowId(rid, 0), intMs(mtime), TAIL_SOURCE_TYPE]);
      const dead = await this.deleteSessionTails(client, [sessionId]);
      // The marker (seq 1) and the segments become the session's seq 0, 1, …
      await client.query(
        `UPDATE content_cache SET id = $5 || '#' || lpad((right(id, 10)::bigint - 1)::text, 10, '0')
          WHERE tenant=$1 AND ${tailOfSession(2)} AND id <> $6`,
        [this.t, ...tailRange(rid), sessionId, tailRowId(rid, 0)]);
      await client.query(`DELETE FROM content_cache WHERE tenant=$1 AND id=$2 AND source_type=$3`, [this.t, tailRowId(rid, 0), TAIL_SOURCE_TYPE]);
      const old = prev.rows[0]?.object_key as string | undefined;
      if (old) dead.push(old);
      if (dead.length > 0) await this.deleteObjectsAfterCommit(dead);
      // The bodies that waited in their rows for this promotion go to object storage now.
      const waiting = await client.query(
        `SELECT id, source_type, content_hash FROM content_cache
          WHERE tenant=$1 AND object_key='' AND content_bytes > 0
            AND ((id=$4 AND source_type='session') OR (${tailOfSession(2)}))`, [this.t, ...tailRange(sessionId)]);
      if (waiting.rows.length > 0) {
        await this.afterCommit(async () => {
          await this.moveEach(waiting.rows.map((r: any) => () => this.moveContentBody(r.id, r.source_type, r.content_hash)));
        });
      }
    })));
    return { promoted: true, storedCount, rebuiltCount };
  }

  async *sessionTailBodies(sessionId: string): AsyncIterable<string | null> {
    for (let after = '', more = true; more;) {
      const rows = await runUnrestricted(() => this.q(
        `SELECT id, content_json, object_key FROM content_cache
          WHERE tenant=$1 AND ${tailOfSession(2)} AND id COLLATE "C" > $5 ORDER BY id COLLATE "C" LIMIT $6`,
        [this.t, ...tailRange(sessionId), after, VISIT_SEGMENTS]));
      yield* await Promise.all(rows.map((r: any) => readCachedBody(r)));
      more = rows.length === VISIT_SEGMENTS;
      if (more) after = rows[rows.length - 1].id as string;
    }
  }

  async *sessionBodyPieces(sessionId: string): AsyncIterable<AsyncIterable<string>> {
    const size = `CASE WHEN object_key <> '' THEN content_bytes ELSE octet_length(content_json) END AS bytes`;
    const base = await this.one(
      `SELECT id, source_type, object_key, ${size} FROM content_cache WHERE tenant=$1 AND id=$2 AND source_type='session'`, [this.t, sessionId]);
    if (!base) return;
    const tails = await runUnrestricted(() => this.q(
      `SELECT id, source_type, object_key, ${size} FROM content_cache WHERE tenant=$1 AND ${tailOfSession(2)} ORDER BY id COLLATE "C"`,
      [this.t, ...tailRange(sessionId)]));
    for (const row of [base, ...tails]) yield this.bodyPieces(row);
  }
  private async *bodyPieces(row: any): AsyncGenerator<string> {
    if (row.object_key && Number(row.bytes) > BODY_PIECE_CHARS) {
      const objects = getObjectStore();
      if (!objects) throw new Error(`cached content ${row.object_key} is in object storage, which this server has no configuration for`);
      yield* gunzipPieces(objects.getStream ? await objects.getStream(row.object_key) : await objects.get(row.object_key));
      return;
    }
    if (Number(row.bytes) <= BODY_PIECE_CHARS) {
      const whole = await runUnrestricted(() => this.one(
        `SELECT content_json, object_key FROM content_cache WHERE tenant=$1 AND id=$2 AND source_type=$3`, [this.t, row.id, row.source_type]));
      const body = whole ? await readCachedBody(whole) : null;
      if (body) yield body;
      return;
    }
    for (let from = 1; ; from += BODY_PIECE_CHARS) {
      const part = await runUnrestricted(() => this.one(
        `SELECT substr(content_json, $4, $5) AS piece FROM content_cache WHERE tenant=$1 AND id=$2 AND source_type=$3`, // desk: allow Q-PERF-5 each piece of one large text is a query of its own, so one piece is in memory
        [this.t, row.id, row.source_type, from, BODY_PIECE_CHARS]));
      if (!part?.piece) return;
      yield part.piece as string;
    }
  }

  /** Serialises the writers of one session's segments: an append and a compaction never overlap. */
  private async lockSessionTails(client: any, sessionIds: string[]): Promise<void> {
    for (const id of [...new Set(sessionIds)].sort()) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`${this.t}:${id}`]);
    }
  }

  /**
   * A segment row has an id that no `memory_metadata` row carries, so the
   * `author_visibility` policy hides it from a member and refuses the insert
   * ("new row violates row-level security policy", HTTP 500 on 2026-11-16). The
   * write runs unrestricted on the open transaction. Segments hold no field that
   * the policy guards: every read of one goes through the base row of its session.
   */
  private async writeSessionTails(client: any, rows: SessionTailRow[], stored?: PreparedContent[]): Promise<void> {
    await runUnrestricted(() => withViewerOn(client, async () => {
      await this.lockSessionTails(client, rows.map((r) => r.sessionId));
      await this.writeCachedContent(client, tailContentRows(rows), stored);
    }));
  }

  /** The body of one segment, or null when it does not exist or cannot be read. */
  async getSessionTailBody(sessionId: string, seq: number): Promise<TailBody | null> {
    const row = await runUnrestricted(() => this.one(
      `SELECT content_json, object_key FROM content_cache WHERE tenant=$1 AND id=$2 AND source_type=$3`,
      [this.t, tailRowId(sessionId, seq), TAIL_SOURCE_TYPE]));
    const body = row ? await readCachedBody(row) : null;
    if (!body) return null;
    try { return JSON.parse(body) as TailBody; } catch { return null; }
  }

  /**
   * Sessions whose segments passed a limit and that no append has touched for the
   * idle time, largest first. An active session is left alone, so a compaction
   * does not race the appends that are still arriving.
   */
  /**
   * Sessions that have a metadata row and no stored conversation: no envelope row,
   * or one with neither a body nor an object key. A collector sends these again.
   * The restore of 2026-11-14 left about 7,300 of them: the rows came back, and
   * the objects that held the conversations had been deleted by the purge.
   * It also lists a session whose archive row has no bytes and no key: the restore left
   * out the key, and a session is only whole with its archive (issue #94). A session with
   * no archive row at all is not in the list, because its tool can have no archive.
   */
  async listSessionsToSendAgain(): Promise<string[]> {
    // The row policy of content_cache looks for the parent of each row, 30,000
    // blocks for 10,000 sessions. So the comparison runs with no viewer, and the
    // second read keeps the sessions that the viewer can see.
    // EXCEPT reads idx_mm_session_feed and idx_content_present one time each. NOT EXISTS
    // looked in the second index for each session: 60,000 blocks for 15,000 sessions (issue #117).
    const empty = await runUnrestricted(() => this.qrWide(
      `SELECT id FROM memory_metadata WHERE tenant = $1 AND source_type = 'session'
       EXCEPT
       SELECT id FROM content_cache WHERE tenant = $1 AND source_type = 'session' AND (content_json <> '' OR object_key <> '')
       UNION
       SELECT session_id FROM raw_sessions WHERE tenant = $1 AND NOT ${HAS_ARCHIVE}`,
      [this.t], { id: 'text' }));
    if (empty.length === 0) return [];
    const rows = await this.qr(
      `SELECT id FROM memory_metadata WHERE tenant=$1 AND source_type='session' AND id = ANY($2)`,
      [this.t, empty.map((r: any) => r.id as string)]);
    return rows.map((r: any) => r.id as string);
  }

  async sessionsNeedingCompaction(opts: { limit?: number; maxSegments?: number; maxBytes?: number; idleMs?: number } = {}): Promise<string[]> {
    // Only small segments count: a segment of 256 KB or more is closed (an append starts
    // the next one), and the pages of a compaction are such segments. Counting them would
    // list a paged session again after every pass.
    const size = `(CASE WHEN object_key <> '' THEN content_bytes ELSE octet_length(content_json) END)`;
    const rows = await runUnrestricted(() => this.q(
      `SELECT left(id, -11) AS sid, sum(${size}) FILTER (WHERE ${size} < $7) AS bytes
         FROM content_cache
        WHERE tenant=$1 AND source_type=$2 AND left(id, -11) NOT LIKE '%~r'
        GROUP BY left(id, -11)
       HAVING (count(*) FILTER (WHERE ${size} < $7) > $3 OR sum(${size}) FILTER (WHERE ${size} < $7) > $4)
          AND max(mtime) < $5
        ORDER BY 2 DESC NULLS LAST
        LIMIT $6`,
      [this.t, TAIL_SOURCE_TYPE, opts.maxSegments ?? TAIL_COMPACT_MAX_SEGMENTS, opts.maxBytes ?? TAIL_COMPACT_MAX_BYTES,
        Date.now() - (opts.idleMs ?? TAIL_COMPACT_IDLE_MS), opts.limit ?? 20, TAIL_SEGMENT_TARGET_BYTES]));
    const ids = rows.map((r: any) => r.sid as string);
    // A base of many messages that is not paged yet, with no append for the idle time.
    const room = (opts.limit ?? 20) - ids.length;
    if (room > 0) {
      const big = await runUnrestricted(() => this.q(
        `SELECT id FROM content_cache
          WHERE tenant=$1 AND source_type='session' AND msg_count NOT IN (0, -2) AND content_bytes > $2 AND mtime < $3
          ORDER BY content_bytes DESC LIMIT $4`,
        [this.t, TAIL_REPAGE_MIN_BASE_BYTES, Date.now() - (opts.idleMs ?? TAIL_COMPACT_IDLE_MS), room]));
      for (const r of big) if (!ids.includes(r.id)) ids.push(r.id as string);
    }
    return ids;
  }

  /**
   * Merge a session's base and segments into a new base, drop the segments and
   * leave the marker that carries the state. One session, in one transaction,
   * under the lock that the appends take. Returns null when there was nothing to
   * merge. Its memory is one envelope.
   */
  async compactSessionTails(sessionId: string, version = 6): Promise<{ segments: number; messages: number; pages?: number } | null> {
    return runUnrestricted(() => this.tx(async (client: any) => {
      await this.lockSessionTails(client, [sessionId]);
      const tails = await client.query(
        `SELECT id, content_json, object_key FROM content_cache
          WHERE tenant=$1 AND ${tailOfSession(2)} ORDER BY id COLLATE "C"`,
        [this.t, ...tailRange(sessionId)]);
      const baseRow = await client.query(
        `SELECT content_json, object_key, mtime, msg_count, content_bytes FROM content_cache WHERE tenant=$1 AND id=$2 AND source_type='session'`,
        [this.t, sessionId]);
      if (baseRow.rows.length === 0) return null;
      // Nothing to merge, unless the base is a large conversation that still holds its messages: that one is paged.
      const holdsMessages = ![0, -2].includes(Number(baseRow.rows[0].msg_count));
      const largeBase = holdsMessages && Number(baseRow.rows[0].content_bytes) > TAIL_REPAGE_MIN_BASE_BYTES;
      if (tails.rows.length < 2 && !largeBase) return null;
      const base = await readCachedBody(baseRow.rows[0]);
      if (!base) return null;
      const bodies = await Promise.all(tails.rows.map((r: any) => readCachedBody(r)));
      const parsed = tails.rows.map((r: any, i: number) => ({ p: parseTailRowId(r.id), body: bodies[i] }));
      if (parsed.some((t: any) => !t.p || t.body === null)) return null;   // a segment cannot be read: leave the session as it is
      const merged = mergeEnvelopeWithTails(base, parsed.map((t: any) => ({ seq: t.p.seq, body: t.body as string })));
      const env = JSON.parse(merged) as { v?: number; messages: Array<{ line?: number }>; subagents?: unknown[]; o?: number; rebuild?: unknown };
      // A staged rebuild lives in the base (see the chunked full sync): the appends that
      // are still to come extend it, so the session is left as it is. -2 marks it, and
      // the worker does not list it again.
      if (env.rebuild !== undefined) {
        await client.query(`UPDATE content_cache SET msg_count=-2 WHERE tenant=$1 AND id=$2 AND source_type='session'`, [this.t, sessionId]);
        return null;
      }
      const mtime = Number(baseRow.rows[0].mtime);
      const o = typeof env.o === 'number' ? env.o : 0;
      const lastLineOf = (msgs: Array<{ line?: number }>): number => (msgs.length > 0 ? (msgs[msgs.length - 1].line ?? 0) : 0);
      const pages = splitIntoPages(env.messages);
      let messageCount = env.messages.length;
      if (pages.length > 1) {
        // A session of many messages is stored as pages: the base keeps no messages and
        // each page is a segment of about 512 KB with its own count, so a page read of
        // the session reads one page and not the whole conversation.
        await this.writeCachedContent(client, [{ id: sessionId, sourceType: 'session', mtime, content: JSON.stringify({ ...env, messages: [], o }), messageCount: 0 }]);
        const segments = pages.map((page, i) => ({
          sessionId, seq: i + 1, mtime,
          tail: { v: env.v ?? version, base: o, o, lastLine: lastLineOf(page), messages: page } as TailBody,
        }));
        await this.writeSessionTails(client, [{ sessionId, seq: 0, mtime, tail: markerTail(version, o, lastLineOf(env.messages)) }, ...segments,
          // The next append reads its state from this row: the last page is in object storage.
          { sessionId, seq: pages.length + 1, mtime, tail: markerTail(version, o, lastLineOf(env.messages)) }]);
      } else {
        await this.writeCachedContent(client, [{ id: sessionId, sourceType: 'session', mtime, content: merged, messageCount }]);
        await this.writeSessionTails(client, [{ sessionId, seq: 0, mtime, tail: markerTail(version, o, lastLineOf(env.messages)) }]);
      }
      return { segments: tails.rows.length, messages: env.messages.length, ...(pages.length > 1 ? { pages: pages.length } : {}) };
    }));
  }

  /** Delete the segments of these sessions and name their objects, inside `client`'s transaction. */
  private async deleteSessionTails(client: any, sessionIds: string[]): Promise<string[]> {
    if (sessionIds.length === 0) return [];
    // Unrestricted for the reason `writeSessionTails` gives: the viewer cannot see these rows.
    const gone: { rows: Array<{ object_key: string }> } = await runUnrestricted(() => withViewerOn(client, () => client.query(
      `DELETE FROM content_cache c USING ${TAIL_SESSIONS} WHERE ${TAIL_IN_RANGE} RETURNING c.object_key`,
      [this.t, ...tailRanges([...new Set(sessionIds)])])));
    return gone.rows.map((r) => r.object_key).filter(Boolean);
  }
  /**
   * Prior cached content for a whole batch, in one query.
   *
   * The ingest read this once per session, twice: once to decide append versus
   * full and once to compare turn counts. See docs/SYNC-BATCH-WRITES.md §4.
   */
  /**
   * Which of these ids already have a metadata row — one query for a batch.
   * The ingest asks this for every session carrying a secret finding.
   */
  async existingItemIds(sourceType: string, ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.q(
      `SELECT id FROM memory_metadata WHERE tenant=$1 AND source_type=$2 AND id = ANY($3)`,
      [this.t, sourceType, ids]);
    return new Set(rows.map((r: { id: string }) => r.id));
  }

  async getCachedContentStaleMany(sourceType: string, ids: string[]): Promise<Map<string, { content: string; mtime: number }>> {
    const out = new Map<string, { content: string; mtime: number }>();
    if (ids.length === 0) return out;
    const rows = await this.q(
      `SELECT id, content_json, object_key, mtime FROM content_cache WHERE tenant=$1 AND source_type=$2 AND id = ANY($3)`,
      [this.t, sourceType, ids]);
    // The bodies may be objects now. Read them in parallel: the ingest asks for
    // a whole batch, and one sequential round trip per session would put the
    // bucket's latency on every sync. A row without a key costs nothing here.
    const bodies = await Promise.all(rows.map((r: any) => readCachedBody(r)));
    const tails = sourceType === 'session' ? await this.tailBodies(rows.map((r: any) => r.id)) : new Map();
    rows.forEach((r: any, i: number) => {
      const base = bodies[i] ?? '';
      const content = base ? mergeEnvelopeWithTails(base, tails.get(r.id) ?? []) : base;
      out.set(r.id, { content, mtime: Number(r.mtime) });
    });
    return out;
  }

  /**
   * The tail-append chunk cursor for a whole batch, in one query.
   *
   * PRIMARY, not replica, for the reason maxSyncChunkIndex gives: a stale read
   * re-issues chunk ids that a prior tick already used and overwrites them.
   */
  async maxSyncChunkIndexMany(itemIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (itemIds.length === 0) return out;
    // The SAME pattern maxSyncChunkIndex uses, anchored at the end and digits
    // only: the caller numbers new chunks from this cursor, and a lower one
    // re-issues ids that already exist. The first entry of a session in
    // idx_chunks_sync_cursor is its maximum.
    const rows = await this.q(
      `SELECT s.id AS item_id, m.n FROM unnest($2::text[]) AS s(id)
        CROSS JOIN LATERAL (
          SELECT ${SYNC_CHUNK_NUMBER} AS n FROM memory_chunks
           WHERE tenant=$1 AND source_type='session' AND item_id = s.id
           ORDER BY ${SYNC_CHUNK_NUMBER} DESC NULLS LAST LIMIT 1) m`,
      [this.t, [...new Set(itemIds)]]);
    for (const r of rows) if (r.n !== null) out.set(r.item_id, Number(r.n));
    return out;
  }

  async setCachedContentMany(rows: Array<{ id: string; sourceType: string; mtime: number; content: string }>): Promise<void> {
    if (rows.length === 0) return;
    await this.tx((client) => this.writeCachedContent(client, rows));
  }

  async setCachedContent(id: string, sourceType: string, mtime: number, content: string, messageCount?: number): Promise<void> {
    await this.tx((client) => this.writeCachedContent(client, [{ id, sourceType, mtime, content, messageCount }]));
  }

  // ── secret findings ──
  async ensureSecretFindingsTable(): Promise<void> { /* created in init() */ }
  async ensureSecretRulesTable(): Promise<void> { /* created in init() */ }
  async ensureSecretDismissalsTable(): Promise<void> { /* created in init() */ }

  /** Replaces the CLIENT-owned findings only — SERVER_DETECTOR rows come from the
   *  server's own re-scan of stored text and outlive any client sync. See
   *  secret-detectors.ts for the ownership split. */
  async replaceSecretFindings(sessionId: string, findings: Args<'replaceSecretFindings'>[1]): Promise<{ written: number }> {
    await this.q(`DELETE FROM secret_findings WHERE tenant=$1 AND session_id=$2 AND detector<>$3`, [this.t, sessionId, SERVER_DETECTOR]);
    return this.insertSecretFindings(sessionId, findings);
  }

  /** Insert-only: used by the server re-scan, which must not retract anything. */
  async addSecretFindings(sessionId: string, findings: Args<'addSecretFindings'>[1]): Promise<{ written: number }> {
    return this.insertSecretFindings(sessionId, findings);
  }

  async replaceSecretFindingsMany(
    bySession: Array<{ sessionId: string; findings: Args<'replaceSecretFindings'>[1] }>,
  ): Promise<{ written: number }> {
    if (bySession.length === 0) return { written: 0 };
    const written = await this.tx((client) => this.writeFindingRows(client, bySession as never));
    return { written };
  }

  private async insertSecretFindings(sessionId: string, findings: Args<'replaceSecretFindings'>[1]): Promise<{ written: number }> {
    const now = Date.now();
    const a = currentAuthor();
    let written = 0;
    for (const f of findings) {
      const r = await tenantQuery(this.pool, this.tenant,
        `INSERT INTO secret_findings (tenant,session_id,detector,rule,line,preview,scanned_at,verified,author_sub,author_device)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (tenant,session_id,detector,rule,line) DO NOTHING`,
        [this.t, sessionId, f.detector, f.rule, f.line, f.preview, now, f.verified === true ? 1 : f.verified === false ? 0 : null, a.sub, a.device],
      );
      written += r.rowCount || 0;
    }
    return { written };
  }

  async secretFindingsSummary(): Promise<Ret<'secretFindingsSummary'>> {
    const [totals, topRules, counted] = await Promise.all([
      this.qr(`SELECT detector, COUNT(*)::int AS findings, COUNT(DISTINCT session_id)::int AS sessions FROM secret_findings WHERE tenant=$1 GROUP BY detector ORDER BY detector`, [this.t]),
      this.qr(`SELECT detector, rule, COUNT(*)::int AS n FROM secret_findings WHERE tenant=$1 GROUP BY detector, rule ORDER BY n DESC LIMIT 30`, [this.t]),
      this.oneRo(`SELECT COUNT(DISTINCT session_id)::int AS n FROM secret_findings WHERE tenant=$1`, [this.t]),
    ]);
    return { totals, topRules, sessionsWithFindings: counted.n } as any;
  }

  async secretFindingsBySession(): Promise<Ret<'secretFindingsBySession'>> {
    return this.qrWide(
      `${VISIBLE_SESSIONS}
       SELECT sf.session_id, sf.detector, sf.n, m.project_path, m.title, m.mtime
       FROM (SELECT session_id, detector, COUNT(*)::int AS n FROM secret_findings WHERE tenant=$1 GROUP BY session_id, detector) sf
       LEFT JOIN sessions m ON m.id=sf.session_id`, [this.t],
      { session_id: 'text', detector: 'text', n: 'number', project_path: 'text', title: 'text', mtime: 'number' }) as any;
  }

  /**
   * Sessions + newest activity per device, for the fleet health panel.
   *
   * `author_device` is NULL for the pre-attribution backlog, and that row is
   * returned too — a large unattributed count must be visible as exactly that,
   * not silently folded into a device or dropped so it looks like data is gone.
   */
  async sessionCountsByDevice(): Promise<Array<{ device: string | null; sessions: number; lastIndexedAt: number }>> {
    const rows = await this.qr(
      `SELECT author_device AS device, COUNT(*)::int AS sessions, MAX(indexed_at) AS last_indexed
         FROM session_metadata WHERE tenant=$1 GROUP BY author_device`,
      [this.t],
    );
    return rows.map((r: { device: string | null; sessions: number; last_indexed: string | number | null }) => ({
      device: r.device ?? null,
      sessions: Number(r.sessions) || 0,
      lastIndexedAt: r.last_indexed != null ? Number(r.last_indexed) : 0,
    }));
  }

  async secretFindingsByProject(): Promise<Ret<'secretFindingsByProject'>> {
    return this.qr(
      `SELECT COALESCE(NULLIF(m.project_path,''),'(unknown)') AS project_path,
              COUNT(*)::int AS occurrences, COUNT(DISTINCT sf.preview)::int AS "distinctSecrets",
              COUNT(DISTINCT CASE WHEN sf.verified=1 THEN sf.preview END)::int AS verified,
              COUNT(DISTINCT sf.session_id)::int AS sessions, MAX(sf.scanned_at) AS "lastSeen"
       FROM secret_findings sf LEFT JOIN memory_metadata m ON m.tenant=sf.tenant AND m.id=sf.session_id AND m.source_type='session'
       WHERE sf.tenant=$1 GROUP BY 1 ORDER BY verified DESC, "distinctSecrets" DESC`, [this.t]) as any;
  }

  async secretFindingsTrend(days = 30): Promise<Ret<'secretFindingsTrend'>> {
    const sinceMs = Date.now() - days * 86_400_000;
    return this.qr(
      `SELECT to_char(to_timestamp(sf.scanned_at/1000),'YYYY-MM-DD') AS day,
              COUNT(*)::int AS occurrences, COUNT(DISTINCT sf.preview)::int AS "distinctSecrets",
              COUNT(DISTINCT CASE WHEN sf.verified=1 THEN sf.preview END)::int AS verified
       FROM secret_findings sf WHERE sf.tenant=$1 AND sf.scanned_at>=$2 GROUP BY day ORDER BY day ASC`, [this.t, sinceMs]) as any;
  }

  async secretFindingsByRule(): Promise<Ret<'secretFindingsByRule'>> {
    return this.qr(
      `SELECT detector, rule, COUNT(*)::int AS occurrences, COUNT(DISTINCT preview)::int AS "distinctSecrets", COUNT(DISTINCT session_id)::int AS sessions,
              (array_agg(DISTINCT session_id))[1:3] AS "sampleSessions", (array_agg(DISTINCT preview))[1:5] AS "samplePreviews"
       FROM secret_findings WHERE tenant=$1 GROUP BY detector, rule ORDER BY "distinctSecrets" DESC, occurrences DESC`, [this.t]) as any;
  }

  async secretPreviewTotals(): Promise<Ret<'secretPreviewTotals'>> {
    return this.qrWide(
      `SELECT preview, COUNT(*)::int AS occurrences, COALESCE(bool_or(verified=1), false) AS verified
       FROM secret_findings WHERE tenant=$1 AND preview IS NOT NULL AND preview<>'' GROUP BY preview ORDER BY preview`, [this.t],
      { preview: 'text', occurrences: 'number', verified: 'boolean' }) as any;
  }

  async secretProjects(...a: Args<'secretProjects'>): Promise<Ret<'secretProjects'>> {
    const [matters] = a;
    const pairs = (await this.qr(
      `SELECT DISTINCT detector, rule FROM secret_findings WHERE tenant=$1`, [this.t])).filter((p) => matters(p.detector, p.rule));
    if (pairs.length === 0) return [];
    // A project counts when one of its sessions holds a secret that matters, also when another session gave the rule.
    const rows = await this.qr(
      `WITH found AS MATERIALIZED (
         SELECT session_id, preview, detector, rule FROM secret_findings WHERE tenant=$1 AND preview<>''),
       sessions AS MATERIALIZED (
         SELECT id, project_path FROM memory_metadata WHERE tenant=$1 AND source_type='session')
       SELECT DISTINCT m.project_path FROM sessions m
        WHERE m.project_path<>'' AND m.id IN (
          SELECT session_id FROM found WHERE preview IN (
            SELECT f.preview FROM found f JOIN unnest($2::text[], $3::text[]) AS p(detector, rule) USING (detector, rule)))
        ORDER BY 1`, [this.t, pairs.map((p) => p.detector), pairs.map((p) => p.rule)]);
    return rows.map((r) => r.project_path);
  }

  async secretFindingsByDistinctSecret(...a: Args<'secretFindingsByDistinctSecret'>): Promise<Ret<'secretFindingsByDistinctSecret'>> {
    const [projectPath, previews] = a;
    const params: unknown[] = [this.t];
    const param = (value: unknown) => `$${params.push(value)}`;
    const rows = await this.qrWide(
      `WITH sessions AS MATERIALIZED (
         SELECT id, project_path FROM memory_metadata WHERE tenant=$1 AND source_type='session')
       SELECT sf.preview, sf.detector, sf.rule, sf.session_id, sf.line, sf.scanned_at, sf.verified, m.project_path
       FROM secret_findings sf LEFT JOIN sessions m ON m.id=sf.session_id
       WHERE sf.tenant=$1 AND sf.preview IS NOT NULL AND sf.preview<>''
       ${previews === undefined ? '' : `AND sf.preview = ANY(${param(previews)})`}
       ${projectPath === undefined ? '' : `AND sf.preview IN (
         SELECT f.preview FROM secret_findings f JOIN sessions s ON s.id=f.session_id
         WHERE f.tenant=$1 AND s.project_path=${param(projectPath)})`}`, params,
      { preview: 'text', detector: 'text', rule: 'text', session_id: 'text', line: 'number', scanned_at: 'number', verified: 'number', project_path: 'text' });
    // Identical JS aggregation to MemoryStore.secretFindingsByDistinctSecret.
    type Acc = { preview: string; rulePairs: Set<string>; detectors: Set<string>; sessions: Map<string, { project: string; lines: Set<number> }>; occurrences: number; firstSeen: number; lastSeen: number; verifiedFlags: Set<number>; };
    const map = new Map<string, Acc>();
    for (const r of rows) {
      let e = map.get(r.preview);
      if (!e) { e = { preview: r.preview, rulePairs: new Set(), detectors: new Set(), sessions: new Map(), occurrences: 0, firstSeen: r.scanned_at, lastSeen: r.scanned_at, verifiedFlags: new Set() }; map.set(r.preview, e); }
      e.rulePairs.add(`${r.detector}:${r.rule}`); e.detectors.add(r.detector);
      let s = e.sessions.get(r.session_id);
      if (!s) { s = { project: r.project_path || '', lines: new Set() }; e.sessions.set(r.session_id, s); }
      s.lines.add(r.line); e.occurrences++;
      if (r.scanned_at < e.firstSeen) e.firstSeen = r.scanned_at;
      if (r.scanned_at > e.lastSeen) e.lastSeen = r.scanned_at;
      if (r.verified !== null && r.verified !== undefined) e.verifiedFlags.add(r.verified);
    }
    return [...map.values()].map(e => {
      let verified: boolean | null = null;
      if (e.verifiedFlags.has(1)) verified = true; else if (e.verifiedFlags.has(0)) verified = false;
      return {
        preview: e.preview,
        rules: [...e.rulePairs].map(rp => { const [detector, rule] = rp.split(':'); return { detector, rule }; }),
        detectors: [...e.detectors].sort(),
        sessions: [...e.sessions.entries()].map(([sessionId, v]) => ({ sessionId, project: v.project, lines: [...v.lines].sort((a, b) => a - b) })),
        sessionCount: e.sessions.size, occurrences: e.occurrences, firstSeen: e.firstSeen, lastSeen: e.lastSeen, verified,
      };
    }) as any;
  }

  async secretCrossSessionCount(preview: string, excludeSessionId: string): Promise<number> {
    return (await this.oneRo(`SELECT COUNT(DISTINCT session_id)::int AS n FROM secret_findings WHERE tenant=$1 AND preview=$2 AND session_id<>$3`, [this.t, preview, excludeSessionId])).n;
  }

  async secretFindingsForSession(sessionId: string): Promise<Ret<'secretFindingsForSession'>> {
    return this.qr(`SELECT detector, rule, line, preview, scanned_at FROM secret_findings WHERE tenant=$1 AND session_id=$2 ORDER BY detector, line`, [this.t, sessionId]) as any;
  }

  // ── secret rules + dismissals ──
  async listSecretRules(tenantId = 'default'): Promise<Ret<'listSecretRules'>> {
    void tenantId; // tenant is the store's scope, not the legacy per-row tenant_id
    return this.q(`SELECT id, $1::text AS tenant_id, name, regex, severity, description, enabled, redact, created_at, updated_at FROM secret_rules WHERE tenant=$1 ORDER BY name`, [this.t]) as any;
  }
  async upsertSecretRule(rule: Args<'upsertSecretRule'>[0]): Promise<{ id: number }> {
    const enabled = rule.enabled === false ? 0 : 1; const redact = rule.redact === true ? 1 : 0; const now = Date.now();
    if (rule.id) {
      await this.q(`UPDATE secret_rules SET name=$2,regex=$3,severity=$4,description=$5,enabled=$6,redact=$7,updated_at=$8 WHERE tenant=$1 AND id=$9`,
        [this.t, rule.name, rule.regex, rule.severity, rule.description || null, enabled, redact, now, rule.id]);
      return { id: rule.id };
    }
    const row = await this.one(
      `INSERT INTO secret_rules (tenant,name,regex,severity,description,enabled,redact,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (tenant,name) DO UPDATE SET regex=excluded.regex, severity=excluded.severity, description=excluded.description, enabled=excluded.enabled, redact=excluded.redact, updated_at=excluded.updated_at
       RETURNING id`,
      [this.t, rule.name, rule.regex, rule.severity, rule.description || null, enabled, redact, now, now]);
    return { id: Number(row.id) };
  }
  async deleteSecretRule(id: number, tenantId = 'default'): Promise<void> {
    void tenantId;
    await this.q(`DELETE FROM secret_rules WHERE tenant=$1 AND id=$2`, [this.t, id]);
  }
  async setSecretDismissal(preview: string, status: Args<'setSecretDismissal'>[1], reason?: string): Promise<void> {
    const a = currentAuthor();
    await this.q(
      `INSERT INTO secret_dismissals (tenant,preview,status,reason,dismissed_at,dismissed_by) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (tenant,preview) DO UPDATE SET status=excluded.status, reason=excluded.reason, dismissed_at=excluded.dismissed_at,
         dismissed_by=COALESCE(excluded.dismissed_by, secret_dismissals.dismissed_by)`,
      [this.t, preview, status, reason || null, Date.now(), a.sub]);
  }
  async clearSecretDismissal(preview: string): Promise<void> {
    await this.q(`DELETE FROM secret_dismissals WHERE tenant=$1 AND preview=$2`, [this.t, preview]);
  }
  async getSecretDismissals(): Promise<Ret<'getSecretDismissals'>> {
    const out = new Map<string, { status: string; reason: string | null; dismissed_at: number }>();
    for (const r of await this.qr(`SELECT preview, status, reason, dismissed_at FROM secret_dismissals WHERE tenant=$1`, [this.t])) {
      out.set(r.preview, { status: r.status, reason: r.reason, dismissed_at: r.dismissed_at });
    }
    return out as any;
  }

  // ── FTS (Postgres tsvector) ──
  /**
   * One ingest request's writes, in ONE transaction on ONE connection.
   *
   * This replaces a set of per-table `*Many` methods. Each of those opened its
   * own transaction, so a request took and released a connection once per
   * table and a failure halfway left the tables disagreeing. It also put the
   * ORDER between them in the caller, where it was incidental: `setItems`
   * clears each session's cached summary, so the session-metadata rows have to
   * be written after it, and that fact belongs next to the statements rather
   * than in a route.
   *
   * Everything here is set-based and guarded — see docs/SYNC-BATCH-WRITES.md.
   * Rows are sorted by their conflict key before each statement, so two
   * concurrent batches lock in the same order and cannot deadlock (§5).
   */
  // ── Row writers, on an already-open client ──────────────────────────────
  // Each is the ONE implementation of its statement: the single-table public
  // methods below wrap these in a transaction of their own, and
  // writeIngestBatch runs them all in a shared one.

  /**
   * #10 follow-up: release chunks from the trivial set when their session grows
   * past the threshold.
   *
   * A session's messageCount and outputTokens only ever rise, so the decision is
   * monotonic: trivial → non-trivial, once. New chunks carry the current value
   * from writeChunkRows, but chunks written earlier keep `trivial = true` until
   * this runs. Without it they would stay out of the pending index and never be
   * embedded. The `trivial = true` guard makes it a no-op for every session that
   * has not just crossed the line.
   */
  private async releaseTrivialChunks(client: any, sessionIds: string[]): Promise<void> {
    if (sessionIds.length === 0) return;
    const policy = embedPolicy();
    await client.query(
      `UPDATE memory_chunks c SET trivial = false
        WHERE c.tenant = $1 AND c.source_type = 'session' AND c.trivial = true
          AND c.item_id = ANY($2)
          AND NOT EXISTS (
            SELECT 1 FROM memory_metadata m
             WHERE m.tenant = c.tenant AND m.id = c.item_id AND m.source_type = 'session'
               AND ${trivialSessionPredicateSql('m', '$3', '$4')})`,
      [this.t, sessionIds, policy.minTurns, policy.maxTrivialOut]);
  }

  private async writeItemRows(client: any, items: MemoryItem[]): Promise<void> {
    const byKey = new Map<string, MemoryItem>();
    for (const it of items) byKey.set(`${it.sourceType}\u0000${it.id}`, it);
    const list = [...byKey.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, v]) => v);
    const now = Date.now();
    // A re-synced session keeps its session_metadata row. Deleting it here
    // dropped the summary the server had generated, and the summary worker sent
    // the session to the LLM again on every full sync. It also dropped the name
    // the user gave the session.
    const a = currentAuthor();
    const rows = list.map((it) => {
      const resolved = !it.projectId && it.projectPath ? resolveProjectId(it.projectPath) : null;
      const projectId = it.projectId ?? (resolved && resolved.source !== 'ignored' ? resolved.id : '');
      return [this.t, it.id, it.sourceType, it.title, it.projectPath, projectId, it.contentPreview || '', it.filePath, intMs(it.mtime), now, JSON.stringify(it.extra || {}), a.sub, a.device];
    });
    await bulkInsert(client, 'memory_metadata',
      ['tenant', 'id', 'source_type', 'title', 'project_path', 'project_id', 'content_preview', 'file_path', 'mtime', 'indexed_at', 'extra_json', 'author_sub', 'author_device'],
      rows,
      `ON CONFLICT (tenant,id,source_type) DO UPDATE SET
         title=excluded.title, project_path=excluded.project_path, project_id=excluded.project_id,
         content_preview=excluded.content_preview, file_path=excluded.file_path, mtime=excluded.mtime,
         indexed_at=excluded.indexed_at, extra_json=excluded.extra_json,
         author_sub=COALESCE(memory_metadata.author_sub, excluded.author_sub),
         author_device=COALESCE(memory_metadata.author_device, excluded.author_device)
       WHERE memory_metadata.title           IS DISTINCT FROM excluded.title
          OR memory_metadata.project_path    IS DISTINCT FROM excluded.project_path
          OR memory_metadata.project_id      IS DISTINCT FROM excluded.project_id
          OR memory_metadata.content_preview IS DISTINCT FROM excluded.content_preview
          OR memory_metadata.file_path       IS DISTINCT FROM excluded.file_path
          OR memory_metadata.mtime           IS DISTINCT FROM excluded.mtime
          OR memory_metadata.extra_json      IS DISTINCT FROM excluded.extra_json`);
    // Release chunks that just crossed the trivial threshold (monotonic).
    const sessionIds = list.filter((it) => it.sourceType === 'session').map((it) => it.id);
    await this.releaseTrivialChunks(client, sessionIds);
  }

  /**
   * `replace` carries the COMPLETE chunk set for each item named, so anything
   * stored under those items and not in it is deleted. `append` carries a tail
   * only and deletes nothing.
   */
  private async writeChunkRows(client: any, chunks: MemoryChunk[], mode: 'replace' | 'append'): Promise<number> {
    const valid = chunks.filter((c) => c.text && c.text.trim().length > 0);
    if (valid.length === 0) return 0;
    const byId = new Map<string, MemoryChunk>();
    for (const c of valid) byId.set(c.chunkId, c);
    const rows = [...byId.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, v]) => v);
    const a = currentAuthor();
    const stored = mode === 'replace' ? await this.storedChunkRows(client, rows) : new Map<string, string>();
    // #10 follow-up: carry the trivial-session decision onto the chunk row. The
    // metadata rows are written before the chunks in the same ingest transaction
    // (writeIngestBatch step 1 before step 5), so this read sees the current
    // extra_json. One lookup for the batch's session items, not per chunk.
    const sessionIds = [...new Set(rows.filter((c) => c.sourceType === 'session').map((c) => c.itemId))];
    const trivialByItem = new Map<string, boolean>();
    if (sessionIds.length > 0) {
      const policy = embedPolicy();
      const r = await client.query(
        `SELECT m.id, ${trivialSessionPredicateSql('m', '$3', '$4')} AS trivial
           FROM memory_metadata m
          WHERE m.tenant = $1 AND m.source_type = 'session' AND m.id = ANY($2)`,
        [this.t, sessionIds, policy.minTurns, policy.maxTrivialOut]);
      for (const row of r.rows as Array<{ id: string; trivial: boolean }>) {
        trivialByItem.set(row.id, row.trivial === true);
      }
    }
    await bulkInsert(client, 'memory_chunks',
      ['tenant', 'chunk_id', 'item_id', 'source_type', 'title', 'text', 'chunk_type', 'project_path', 'project_id', 'file_path', 'mtime', 'author_sub', 'author_device', 'trivial'],
      rows.flatMap((c) => {
        const resolved = !c.projectId && c.projectPath ? resolveProjectId(c.projectPath) : null;
        const projectId = c.projectId ?? (resolved && resolved.source !== 'ignored' ? resolved.id : '');
        const trivial = c.sourceType === 'session' ? (trivialByItem.get(c.itemId) ?? false) : false;
        const text = applyChunkPrivacy(c.text);
        // PostgreSQL makes the search terms of each row of an INSERT before it finds that the row did not change.
        if (stored.get(c.chunkId) === chunkMark([c.title, md5(text), c.chunkType, c.projectPath, projectId, c.filePath, trivial])) return [];
        return [[this.t, c.chunkId, c.itemId, c.sourceType, c.title, text, c.chunkType, c.projectPath, projectId, c.filePath, intMs(c.mtime), a.sub, a.device, trivial]];
      }),
      `ON CONFLICT (tenant,chunk_id) DO UPDATE SET text=excluded.text, title=excluded.title,
         chunk_type=excluded.chunk_type, project_path=excluded.project_path,
         project_id=excluded.project_id, file_path=excluded.file_path, mtime=excluded.mtime,
         trivial=excluded.trivial,
         author_sub=COALESCE(memory_chunks.author_sub, excluded.author_sub),
         author_device=COALESCE(memory_chunks.author_device, excluded.author_device)
       WHERE memory_chunks.text         IS DISTINCT FROM excluded.text
          OR memory_chunks.title        IS DISTINCT FROM excluded.title
          OR memory_chunks.chunk_type   IS DISTINCT FROM excluded.chunk_type
          OR memory_chunks.project_path IS DISTINCT FROM excluded.project_path
          OR memory_chunks.project_id   IS DISTINCT FROM excluded.project_id
          OR memory_chunks.file_path    IS DISTINCT FROM excluded.file_path
          OR memory_chunks.trivial      IS DISTINCT FROM excluded.trivial`);

    if ([...stored.keys()].some((id) => !byId.has(id))) {
      const items = new Map<string, [string, string]>();
      for (const c of rows) items.set(`${c.sourceType}\u0000${c.itemId}`, [c.sourceType, c.itemId]);
      const its = [...items.values()];
      const dParams: unknown[] = [this.t];
      const dTuples = its.map((it) => { const b = dParams.length; dParams.push(it[0], it[1]); return `($${b + 1},$${b + 2})`; });
      dParams.push(rows.map((c) => c.chunkId));
      await client.query(
        `DELETE FROM memory_chunks
          WHERE tenant=$1 AND (source_type,item_id) IN (${dTuples.join(',')})
            AND chunk_id <> ALL($${dParams.length})`,
        dParams);
    }
    return rows.length;
  }

  /** The stored chunks of the items of `rows`: the id, and the values that the upsert compares. */
  private async storedChunkRows(client: any, rows: MemoryChunk[]): Promise<Map<string, string>> {
    const items = new Map(rows.map((c) => [`${c.sourceType}\u0000${c.itemId}`, c]));
    const r = await client.query(
      `SELECT c.chunk_id, c.title, md5(c.text) AS text_md5, c.chunk_type, c.project_path, c.project_id, c.file_path, c.trivial
         FROM unnest($2::text[], $3::text[]) AS i(source_type, item_id)
         JOIN memory_chunks c ON c.tenant=$1 AND c.source_type=i.source_type AND c.item_id=i.item_id`,
      [this.t, [...items.values()].map((c) => c.sourceType), [...items.values()].map((c) => c.itemId)]);
    return new Map(r.rows.map((s: any) => [s.chunk_id as string,
      chunkMark([s.title, s.text_md5, s.chunk_type, s.project_path, s.project_id, s.file_path, s.trivial])]));
  }

  /**
   * Store the bodies of cached content, and give the rows that name them.
   *
   * It makes no database call, so writeIngestBatch starts it before its first
   * statement and awaits it at the content step: the uploads and the statements
   * then take the time of the longer of the two.
   */
  private async storeCachedBodies(rows: CachedContentRow[]): Promise<PreparedContent[]> {
    const byKey = new Map<string, CachedContentRow>();
    for (const r of rows) byKey.set(`${r.sourceType}\u0000${r.id}`, r);
    const list = [...byKey.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, v]) => v);

    const objects = getObjectStore();
    const prepared = list.map((r): PreparedContent => {
      const body = applyChunkPrivacy(r.content);
      // A small segment stays in its row: an object-store write for a few KB costs more than it saves.
      const inline = r.sourceType === TAIL_SOURCE_TYPE && Buffer.byteLength(body, 'utf8') < TAIL_INLINE_MAX_BYTES;
      if (!objects || inline) return { r, body, contentJson: body, objectKey: '', hash: '', bytes: 0 };
      const hash = contentDigest(body);
      const bytes = Buffer.byteLength(body, 'utf8');
      // The size with no key marks a body that is still to move; see moveBodiesToObjects.
      if (this.pinned && bytes <= ROW_FIRST_MAX_BYTES) return { r, body, contentJson: body, objectKey: '', hash, bytes };
      return {
        r,
        body,
        contentJson: '',
        objectKey: contentObjectKey(this.t, r.sourceType, r.id, hash),
        hash,
        bytes,
      };
    });

    // The object is written FIRST, as for the raw archive: a row that names an
    // object which was never stored breaks every later read, while an object
    // with no row costs storage and serves nobody. If the bucket refuses the
    // write, fall back to the column for this batch rather than failing a sync
    // — the read path accepts either shape, so the conversation is kept.
    if (objects) {
      try {
        await Promise.all(prepared.filter((p) => p.objectKey).map(async (p) => objects.put(p.objectKey, await gzipTextAsync(p.body))));
      } catch (e) {
        const { createLogger } = await import('../logger.js');
        createLogger('pg').warn({ err: e, rows: prepared.length }, 'content cache: object PUT failed, keeping bodies in Postgres');
        return prepared.map(({ r, body }) => ({ r, body, contentJson: body, objectKey: '', hash: '', bytes: 0 }));
      }
    }
    return prepared;
  }

  /** `stored` is the result of storeCachedBodies for the same rows, when the caller started it earlier. */
  private async writeCachedContent(client: any, rows: CachedContentRow[], stored?: PreparedContent[]): Promise<void> {
    if (rows.length === 0) return;
    const prepared = stored ?? await this.storeCachedBodies(rows);
    const list = prepared.map((p) => p.r);
    const objects = getObjectStore();

    // The keys this batch supersedes come from the snapshot of the upsert itself, so
    // a concurrent writer's newer key is never deleted here.
    const written = await bulkInsert(client, 'content_cache',
      ['tenant', 'id', 'source_type', 'content_json', 'object_key', 'content_hash', 'content_bytes', 'mtime', 'msg_count'],
      prepared.map((p) => [this.t, p.r.id, p.r.sourceType, p.contentJson, p.objectKey, p.hash, p.bytes, intMs(p.r.mtime), p.r.messageCount ?? -1]),
      // A body that object storage holds already keeps its object.
      `ON CONFLICT (tenant,id,source_type) DO UPDATE
          SET content_json=CASE WHEN ${SAME_STORED_BODY} THEN content_cache.content_json ELSE excluded.content_json END,
              object_key=CASE WHEN ${SAME_STORED_BODY} THEN content_cache.object_key ELSE excluded.object_key END,
              content_hash=excluded.content_hash, content_bytes=excluded.content_bytes,
              mtime=excluded.mtime, msg_count=excluded.msg_count
        WHERE (NOT (${SAME_STORED_BODY}) AND (content_cache.content_json IS DISTINCT FROM excluded.content_json
                                           OR content_cache.object_key IS DISTINCT FROM excluded.object_key))
           OR content_cache.mtime        IS DISTINCT FROM excluded.mtime
           OR content_cache.msg_count    IS DISTINCT FROM excluded.msg_count
        RETURNING id, source_type, object_key, (SELECT p.object_key FROM content_cache p
           WHERE p.tenant=content_cache.tenant AND p.id=content_cache.id AND p.source_type=content_cache.source_type) AS prev_key`);

    // An updated body lives under a new hash key; the old object is named by no
    // row after the commit, so delete it then. An unchanged body keeps the same
    // key and is never in this set.
    const dead: string[] = objects
      ? written.filter((w) => w.prev_key && w.prev_key !== w.object_key).map((w) => w.prev_key as string) : [];
    // A new base replaces everything the old base and its segments held, so the
    // segments of these sessions go with it, and so do their objects.
    const replaced = list.filter((r) => r.sourceType === 'session').map((r) => r.id);
    dead.push(...await this.deleteSessionTails(client, replaced));
    if (dead.length > 0) await this.deleteObjectsAfterCommit(dead);
    // A row that kept its object, or that did not change, has nothing to move.
    // A staged part of a rebuild stays in its row until the promotion, which reads all the
    // parts again. From object storage that took 0.3 to 1.5 s of the last request of a
    // rebuild on 2026-12-29 (issue #97). The worker moves the parts of an abandoned one.
    const inRow = new Set(written.filter((w) => !w.object_key).map((w) => `${w.source_type}\u0000${w.id}`));
    const moves = prepared.filter((p) => p.bytes > 0 && !(p.r.sourceType === TAIL_SOURCE_TYPE && isStagedSegment(p.r.id)) && inRow.has(`${p.r.sourceType}\u0000${p.r.id}`))
      .map((p) => ({ id: p.r.id, sourceType: p.r.sourceType, hash: p.hash, bytes: p.bytes, body: p.body as string | undefined }));
    if (moves.length > 0) {
      await this.afterCommit(
        async () => { await this.moveEach(moves.map((m) => () => this.moveContentBody(m.id, m.sourceType, m.hash, m.body))); },
        { bytes: moves.reduce((n, m) => n + m.bytes, 0), drop: () => { for (const m of moves) m.body = undefined; } });
    }
  }

  /** Run the moves, MOVES_AT_ONCE at a time. A move that fails leaves its body in the row for the next pass. */
  private async moveEach(moves: Array<() => Promise<boolean>>): Promise<{ moved: number; failed: number }> {
    const out = { moved: 0, failed: 0 };
    for (let i = 0; i < moves.length; i += MOVES_AT_ONCE) {
      for (const r of await Promise.allSettled(moves.slice(i, i + MOVES_AT_ONCE).map((move) => move()))) {
        if (r.status === 'fulfilled') { if (r.value) out.moved++; continue; }
        out.failed++;
        const { createLogger } = await import('../logger.js');
        createLogger('pg').warn({ err: r.reason }, 'a stored body was not moved to object storage');
      }
    }
    return out;
  }

  /**
   * Put one body from its row into object storage, and leave the key in the row.
   * The object exists before the row names it, and the row changes only while it
   * holds the same body. Each move has a key of its own, so a move that finds
   * another body in the row deletes an object that no row can name. `held` is the
   * body, when the caller has it.
   */
  private async moveContentBody(id: string, sourceType: string, hash: string, held?: string): Promise<boolean> {
    const objects = getObjectStore();
    if (!objects) return false;
    const body = held ?? (await runUnrestricted(() => this.one(
      `SELECT content_json FROM content_cache
        WHERE tenant=$1 AND id=$2 AND source_type=$3 AND object_key='' AND content_hash=$4 AND content_json<>''`,
      [this.t, id, sourceType, hash])))?.content_json as string | undefined;
    if (!body) return false;
    const key = contentObjectKey(this.t, sourceType, id, `${hash}.${randomBytes(8).toString('hex')}`);
    await objects.put(key, await gzipTextAsync(body));
    const named = await runUnrestricted(() => this.q(
      `UPDATE content_cache SET object_key=$5, content_json=''
        WHERE tenant=$1 AND id=$2 AND source_type=$3 AND object_key='' AND content_hash=$4 AND content_json<>'' RETURNING id`,
      [this.t, id, sourceType, hash, key]));
    if (named.length === 0) await objects.delete(key);
    return named.length > 0;
  }

  /** The same move for one raw archive. The time, the size and the mtime name one stored copy. */
  private async moveRawArchive(sessionId: string, at: { capturedAt: number; size: number; mtime: number }, held?: Buffer): Promise<boolean> {
    const objects = getObjectStore();
    if (!objects) return false;
    const copy = [this.t, sessionId, at.capturedAt, at.size, at.mtime];
    const gz = held ?? (await runUnrestricted(() => this.one(
      `SELECT gz FROM raw_sessions
        WHERE tenant=$1 AND session_id=$2 AND captured_at=$3 AND size=$4 AND mtime=$5 AND object_key='' AND gz IS NOT NULL`, copy)))?.gz as Buffer | undefined;
    if (!gz) return false;
    const key = rawObjectKey(this.t, sessionId, randomBytes(8).toString('hex'));
    await objects.put(key, gz);
    const named = await runUnrestricted(() => this.q(
      `UPDATE raw_sessions SET object_key=$6, gz=NULL
        WHERE tenant=$1 AND session_id=$2 AND captured_at=$3 AND size=$4 AND mtime=$5 AND object_key='' AND gz IS NOT NULL
       RETURNING session_id`, [...copy, key]));
    if (named.length === 0) await objects.delete(key);
    return named.length > 0;
  }

  async moveBodiesToObjects(opts: { limit?: number } = {}): Promise<{ moved: number; failed: number }> {
    if (!getObjectStore()) return { moved: 0, failed: 0 };
    const limit = opts.limit ?? 200;
    // The parts of a rebuild that is still arriving stay: its last request reads all of them. This pass
    // moved them each 10 minutes, and 81 of 185 promotions between 18:00 UTC on 2026-12-29 and 02:15 on
    // 2026-12-30 read their parts from object storage again (issue #62).
    const bodies = await runUnrestricted(() => this.q(
      `SELECT id, source_type, content_hash FROM content_cache
        WHERE tenant=$1 AND object_key='' AND content_bytes > 0
          AND NOT (source_type=$3 AND left(id, -11) LIKE '%' || $4::text AND mtime > $5)
        ORDER BY id, source_type LIMIT $2`,
      [this.t, limit, TAIL_SOURCE_TYPE, REBUILD_SUFFIX, Date.now() - REBUILD_ARRIVES_MS]));
    const archives = await runUnrestricted(() => this.q(
      `SELECT session_id, captured_at, size, mtime FROM raw_sessions
        WHERE tenant=$1 AND object_key='' AND gz IS NOT NULL ORDER BY session_id LIMIT $2`, [this.t, limit]));
    return this.moveEach([
      ...bodies.map((r) => () => this.moveContentBody(r.id, r.source_type, r.content_hash)),
      ...archives.map((r) => () => this.moveRawArchive(r.session_id, { capturedAt: Number(r.captured_at), size: Number(r.size), mtime: Number(r.mtime) })),
    ]);
  }

  private async writeTouchMtime(client: any, rows: Array<{ sessionId: string; mtime: number }>): Promise<void> {
    const byId = new Map<string, number>();
    for (const r of rows) byId.set(r.sessionId, intMs(r.mtime));
    const list = [...byId.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const a = currentAuthor();
    // A row that self-heal recreated from its archive has a NULL author, because
    // the archive does not record one. author_write_update lets a member update
    // that row only when the result carries the member as author, so the touch
    // claims it the same way the setItem upsert does.
    await client.query(
      `UPDATE memory_metadata m SET mtime = v.mtime, indexed_at = $3,
              author_sub = COALESCE(m.author_sub, $5),
              author_device = COALESCE(m.author_device, $6)
         FROM (SELECT * FROM unnest($2::text[], $4::bigint[]) AS t(id, mtime)) v
        WHERE m.tenant = $1 AND m.source_type = 'session' AND m.id = v.id
          AND m.mtime IS DISTINCT FROM v.mtime`,
      [this.t, list.map((x) => x[0]), Date.now(), list.map((x) => x[1]), a.sub, a.device]);
  }

  private async writeFindingRows(client: any, bySession: IngestBatch['findings'] & object): Promise<number> {
    const ids = bySession.map((b) => b.sessionId).sort();
    const now = Date.now();
    const a = currentAuthor();
    const byKey = new Map<string, unknown[]>();
    for (const { sessionId, findings } of bySession) {
      for (const f of findings) {
        byKey.set(`${sessionId}\u0000${f.detector}\u0000${f.rule}\u0000${f.line}`, [
          this.t, sessionId, f.detector, f.rule, f.line, f.preview, now,
          f.verified === true ? 1 : f.verified === false ? 0 : null, a.sub, a.device,
        ]);
      }
    }
    const rows = [...byKey.entries()].sort((x, y) => x[0].localeCompare(y[0])).map(([, v]) => v);
    await client.query(
      `DELETE FROM secret_findings WHERE tenant=$1 AND session_id = ANY($2) AND detector<>$3`,
      [this.t, ids, SERVER_DETECTOR]);
    if (rows.length === 0) return 0;
    await bulkInsert(client, 'secret_findings',
      ['tenant', 'session_id', 'detector', 'rule', 'line', 'preview', 'scanned_at', 'verified', 'author_sub', 'author_device'],
      rows,
      `ON CONFLICT (tenant,session_id,detector,rule,line) DO NOTHING`);
    // Every row is new: the DELETE cleared this session's client-owned findings
    // and the only rows left are the server's, whose detector differs.
    return rows.length;
  }

  private async writeLinkRows(client: any, links: MemoryLink[]): Promise<void> {
    const byKey = new Map<string, MemoryLink>();
    for (const l of links) byKey.set(`${l.sourceType}\u0000${l.sourceId}\u0000${l.targetType}\u0000${l.targetId}\u0000${l.linkType}`, l);
    const now = Date.now();
    const rows = [...byKey.entries()].sort((a, b) => a[0].localeCompare(b[0]))
      .map(([, l]) => [this.t, l.sourceType, l.sourceId, l.targetType, l.targetId, l.linkType, l.confidence ?? null, now]);
    await bulkInsert(client, 'memory_links',
      ['tenant', 'source_type', 'source_id', 'target_type', 'target_id', 'link_type', 'confidence', 'created_at'],
      rows,
      'ON CONFLICT (tenant,source_type,source_id,target_type,target_id,link_type) DO UPDATE SET confidence=excluded.confidence, created_at=excluded.created_at');
  }

  async writeIngestBatch(batch: IngestBatch, _meta?: unknown, _side?: unknown): Promise<IngestCounts> {
    const counts: IngestCounts = emptyCounts();
    if (isEmptyBatch(batch)) return counts;

    const markerSessions = [...new Set((batch.compute ?? []).filter((c) => c.kind === 'markers').map((c) => c.sessionId))];

    // The batch runs as the MEMBER. Metadata, chunks, session metadata and
    // findings are stamped with currentAuthor() and carry an author-write-guard
    // (author_sub = app.viewer), so under the '*' context they were stamped NULL
    // and failed author_write_insert inside the ingest transaction.
    //
    // Steps 7, 8 and 9 alone run unrestricted: compute_cache, memory_links and
    // session_outcome_cache carry a SELECT policy that PostgreSQL applies as the
    // WITH CHECK of an upsert, so a row for a session whose metadata is not
    // visible to this viewer would fail with 42501 and take the entire request
    // with it. None of the three has an author-write-guard, and reads keep the member's real viewer, so this
    // makes nothing newly visible — the same reasoning as setCompute and addLink.
    //
    // The bodies go to object storage while steps 1 to 10 run. On 2026-12-28 the
    // write step was the longest one in 9 of 13 slow syncs, 0.45 to 1.35 s, and it
    // waited for these uploads between two statements (issue #62).
    const cached = batch.cachedContent ?? [];
    const tails = batch.sessionTails ?? [];
    // Settled: a statement that fails first ends the batch with its own error, and
    // a body that cannot be prepared ends it at step 11.
    const bodies = Promise.allSettled([this.storeCachedBodies(cached), this.storeCachedBodies(tailContentRows(tails))]);
    await this.tx(async (client) => {
      // 1. Metadata rows. FIRST: this clears the cached summary of every
      //    session it writes, and step 3 puts the new summaries back.
      if (batch.items?.length) await this.writeItemRows(client, batch.items);

      // 2. Appended sessions: mtime only. Title, preview and extra are
      //    head-derived and must survive an append untouched.
      if (batch.touchMtime?.length) await this.writeTouchMtime(client, batch.touchMtime);

      // 3. Session metadata, after the clear in step 1.
      if (batch.sessionMeta?.length) await writeSessionMetaRows(client, this.t, batch.sessionMeta);

      // 3b. Tool titles, after step 3 and on this client. They went through
      //     the metadata cache, on a connection of its own: a rolled-back
      //     ingest kept them, and a title for a session this batch writes
      //     waited on the row lock that this transaction holds until COMMIT.
      if (batch.toolTitles?.length) await writeToolTitleRows(client, this.t, batch.toolTitles);

      // 5. Chunks. The full set replaces an item's rows; the tail set appends.
      if (batch.chunks?.length) counts.chunks += await this.writeChunkRows(client, batch.chunks, 'replace');
      if (batch.appendChunks?.length) counts.chunks += await this.writeChunkRows(client, batch.appendChunks, 'append');

      // 6. Secret findings: one delete for every session named, one insert.
      if (batch.findings?.length) counts.findings += await this.writeFindingRows(client, batch.findings);

      // 7. Derived computations, with the markers shrink guard read once.
      const compute = batch.compute ?? [];
      const links = batch.links ?? [];
      if (compute.length || links.length) {
        await runUnrestricted(() => withViewerOn(client, async () => {
          if (compute.length) {
            const stale = await readStaleMarkers(client, this.t, markerSessions);
            counts.computeOffered += await writeComputeRows(client, this.t, compute, stale);
          }

          // 8. Links between items.
          if (links.length) await this.writeLinkRows(client, links);
        }));
      }

      // 9. Outcome badges, unrestricted for the reason in writeOutcomeRows.
      if (batch.outcomes?.length) {
        const outcomes = batch.outcomes;
        await runUnrestricted(() => withViewerOn(client, () => writeOutcomeRows(client, this.t, outcomes)));
      }

      // 10. Knowledge graph, as the member. The lookup of existing triples
      //     runs on this transaction, so it sees the rows this batch wrote.
      const exec = async (sql: string, params: unknown[]) => (await client.query(sql, params)).rows;
      if (batch.kgEntities?.length) await upsertKgEntities(exec, this.t, batch.kgEntities);
      if (batch.kgTriples?.length) {
        counts.kgTriplesInserted += (await importKgTriples(exec, exec, this.t, batch.kgTriples)).inserted;
      }

      // 11. Cached conversation envelopes, last: every statement above ran while
      //     their bodies were on the way to object storage.
      const [storedCached, storedTails] = await bodies;
      if (storedCached.status === 'rejected') throw storedCached.reason;
      if (storedTails.status === 'rejected') throw storedTails.reason;
      if (cached.length) await this.writeCachedContent(client, cached, storedCached.value);
      // 12. Tail segments, after the bases: a new base deletes the segments of its
      //     session, and a segment of this batch must come after that delete.
      if (tails.length) await this.writeSessionTails(client, tails, storedTails.value);
    });
    return counts;
  }

  async addChunksFTS(chunks: MemoryChunk[]): Promise<number> {
    if (chunks.length === 0) return 0;
    return this.tx((client) => this.writeChunkRows(client, chunks, 'replace'));
  }
  async subagentChunks(sessionIds: readonly string[], needle: string, opts: { kind?: string; limit: number }): Promise<Array<{ session_id: string; chunk_id: string; text: string; chunk_type: string }>> {
    if (sessionIds.length === 0) return [];
    const rows = await this.qr(
      `SELECT c.item_id AS session_id, c.chunk_id, c.text, c.chunk_type
         FROM unnest($2::text[]) WITH ORDINALITY AS i(id, ord)
         JOIN memory_chunks c ON c.tenant=$1 AND c.source_type='session' AND c.item_id=i.id
        WHERE c.chunk_type LIKE 'subagent:%' AND ($4::text IS NULL OR c.chunk_type = 'subagent:' || $4)
          AND strpos(lower(c.text), lower($3)) > 0
        ORDER BY i.ord, COALESCE(substring(c.chunk_id FROM ':([0-9]+)$')::bigint, 0) LIMIT $5`,
      [this.t, sessionIds, needle, opts.kind ?? null, opts.limit]);
    return rows as any;
  }
  async listChunksByItem(sourceType: string, itemId: string): Promise<Array<{ chunk_id: string; title: string; text: string; chunk_type: string; mtime: number }>> {
    const rows = await this.qr(
      `SELECT chunk_id, title, text, chunk_type, mtime FROM memory_chunks WHERE tenant=$1 AND source_type=$2 AND item_id=$3`,
      [this.t, sourceType, itemId]);
    const idx = (c: string) => { const m = /:(\d+)$/.exec(c); return m ? Number(m[1]) : 0; };
    rows.sort((a: any, b: any) => idx(a.chunk_id) - idx(b.chunk_id));
    return rows.map((r: any) => ({ chunk_id: r.chunk_id, title: r.title, text: r.text, chunk_type: r.chunk_type, mtime: Number(r.mtime) }));
  }

  // ── Tail-sync (append-only transcripts) ─────────────────────────
  // See docs/SYNC-INCREMENTAL.md. append = INSERT without the per-item DELETE.

  async appendChunksFTS(chunks: MemoryChunk[]): Promise<number> {
    if (chunks.length === 0) return 0;
    return this.tx((client) => this.writeChunkRows(client, chunks, 'append'));
  }
  async maxSyncChunkIndex(itemId: string): Promise<number> {
    // PRIMARY, not replica: this is the tail-append chunk-id cursor. The caller
    // numbers new chunks `:sync:<maxIdx+1+i>`, then appendChunksFTS upserts on
    // (tenant,chunk_id) DO UPDATE. A stale replica that under-reports the max
    // would re-issue ids that collide with chunks a prior tick already appended,
    // OVERWRITING them (silent data loss). Read-after-write → must see all prior
    // appends, so it stays on the write pool.
    const rows = await this.q(
      `SELECT chunk_id FROM memory_chunks WHERE tenant=$1 AND source_type='session' AND item_id=$2 AND chunk_id LIKE '%:sync:%'`,
      [this.t, itemId]);
    let max = 0;
    for (const r of rows as any[]) {
      const m = /:sync:(\d+)$/.exec(r.chunk_id);
      if (m) { const n = Number(m[1]); if (n > max) max = n; }
    }
    return max;
  }

  async touchSessionMtimeMany(rows: Array<{ sessionId: string; mtime: number }>): Promise<void> {
    if (rows.length === 0) return;
    await this.tx((client) => this.writeTouchMtime(client, rows));
  }

  async touchSessionMtime(sessionId: string, mtime: number): Promise<void> {
    const a = currentAuthor();
    // Claims a NULL-author row; see writeTouchMtime.
    await this.q(
      `UPDATE memory_metadata SET mtime=$3, indexed_at=$4,
              author_sub=COALESCE(author_sub, $5), author_device=COALESCE(author_device, $6)
        WHERE tenant=$1 AND id=$2 AND source_type='session'`,
      [this.t, sessionId, intMs(mtime), Date.now(), a.sub, a.device]);
  }
  async pruneEmptySessions(): Promise<number> {
    const r = await tenantQuery(this.pool, this.t,
      `DELETE FROM memory_metadata m WHERE m.tenant=$1 AND m.source_type='session'
         AND NOT EXISTS (SELECT 1 FROM content_cache c WHERE c.tenant=m.tenant AND c.id=m.id AND c.source_type='session')
         AND NOT EXISTS (SELECT 1 FROM memory_chunks f WHERE f.tenant=m.tenant AND f.item_id=m.id AND f.source_type='session')`,
      [this.t]);
    return r.rowCount || 0;
  }

  async deleteItemFTS(sourceType: string, itemId: string): Promise<void> {
    await this.q(`DELETE FROM memory_chunks WHERE tenant=$1 AND source_type=$2 AND item_id=$3`, [this.t, sourceType, itemId]);
    // Also drop vector rows for the item so deleted content can't resurface in
    // semantic search (memory_vectors carries its own text). Guarded: the table
    // may not exist when no embedder is configured.
    try { await this.q(`DELETE FROM memory_vectors WHERE tenant=$1 AND source_type=$2 AND item_id=$3`, [this.t, sourceType, itemId]); } catch { /* absent */ }
  }
  async rebuildFTS(): Promise<void> { /* tsvector is a generated column — nothing to rebuild */ }
  async clearFTS(): Promise<void> { await this.q(`DELETE FROM memory_chunks WHERE tenant=$1`, [this.t]); }

  async searchFTS(query: string, options: Args<'searchFTS'>[1] = {}): Promise<MemorySearchResult[]> {
    const { topK = 20, sourceTypes, projectIdFilter, sinceMs } = options;
    // Free-tier search window: a floor on chunk mtime. undefined = unwindowed —
    // the paid/self-host query stays byte-identical.
    const windowFloor = sinceMs && Number.isFinite(sinceMs) ? sinceMs : undefined;
    const orTsq = orPrefixTsQuery(query);
    if (!orTsq) return [];
    // R7: precision-first — for short queries try requiring ALL terms (AND);
    // fall back to OR below if that returns too few hits (see re-run at end).
    const andTsq = andPrefixTsQuery(query);
    // $2 selects the matches and $3 ranks them.
    const params: unknown[] = [this.t, orTsq, orTsq];
    let where = `tenant=$1 AND tsv @@ to_tsquery('english',$2)`;
    if (sourceTypes && sourceTypes.length > 0) { params.push(sourceTypes); where += ` AND source_type = ANY($${params.length})`; }
    // `-p`/projectFilter is a cleartext PATH SUBSTRING (e.g. "acme-monorepo"),
    // not a resolved project_id — match it against project_path, case-insensitive.
    // Exact project_id match here meant a substring never matched and `-p`
    // silently returned nothing for every project.
    if (projectIdFilter) { params.push(`%${PgStore.likeLiteral(projectIdFilter)}%`); where += ` AND project_path ILIKE $${params.length}`; }
    if (windowFloor !== undefined) { params.push(windowFloor); where += ` AND mtime >= $${params.length}`; }
    params.push(FTS_CANDIDATE_CAP);
    const capParam = params.length;
    params.push(topK * 5);
    const limitParam = params.length;
    params.push(Date.now());
    const nowParam = params.length;
    // Ranking = normalized relevance × subagent demotion + bounded recency bonus.
    //
    //   - Normalization (`rank / max(rank)`) keeps it query-scale-independent.
    //   - Subagent transcripts (chunk_type 'subagent:…') are keyword-dense
    //     internal expansions that win raw ts_rank against the user's own
    //     conversations — measured: a months-old subagent blob outranked
    //     yesterday's session for that session's own key terms. ×0.4 keeps
    //     them findable but never lets them bury the primary conversation.
    //   - Recency is a PRIOR for a memory product, not just a tiebreak:
    //     +0.15 × exp(−age/14d), bounded — a strong old match (1.0) still
    //     beats a weak recent one (≤0.55+0.15); near-equals resolve to the
    //     newer session. mtime DESC stays as the final tiebreak. The age term
    //     is clamped (LEAST(…, 60)) because Postgres RAISES "value out of
    //     range: underflow" for exp() of a large negative — an mtime=0/ancient
    //     row would otherwise error the whole query, i.e. kill every search.
    // ts_rank normalization flag 1 divides by 1+log(doc length): long
    // keyword-dense blobs (subagent transcripts, pasted logs) otherwise
    // dominate on raw term frequency no matter what multiplier we apply.
    //
    // PERFORMANCE (#10): ranking never reads a body. The innermost query keeps
    // the 500 best raw ranks (chunk_id, chunk_type, mtime — no `text`); the
    // middle query applies the normalized-relevance, demotion, recency and
    // importance priors and keeps the top `topK*5`. The bodies are joined back
    // in for those rows only, so a search detoasts at most ~100 excerpts
    // instead of every candidate, and the sort never touches the toasted
    // column. `c` is the same table and the same tenant, so RLS and the
    // visible-set semantics are unchanged. The join takes the place of the row
    // (ctid), which is one block for each row: the key index took three or more.
    // All parts of one statement see the same rows, so a place names one row.
    //
    // The innermost query bounds the rows that `ts_rank` reads (#60): it keeps
    // the newest FTS_RANK_CAP matches. The bound needs the word sample of
    // `fts-terms.ts`; without it the search ranks every match.
    //
    // The importance term (the classifier tags decisions/milestones as
    // ':imp4'/':imp5' in chunk_type) is a small bounded boost above
    // equal-keyword chatter (imp5 → +0.10, untagged → +0.02).
    // Named-conversation matches. A user-assigned title (Claude Code /rename
    // parity) is the strongest "find the one I named X" intent signal, so these
    // sessions surface FIRST. Read straight from session_metadata.user_title —
    // durable across re-index, unlike a synthetic FTS chunk (addChunksFTS wipes
    // an item's chunks on every re-sync). groupChunks preserves insertion order,
    // so prepending puts named hits at the top; a session that is both a named
    // hit and an FTS hit merges into the single named entry.
    // They are read while the words are ranked. One after the other, the two took 438 and 179 ms in a trace of 2027-01-01 (#95).
    const named = this.namedSessions(query.trim(), topK, sourceTypes, projectIdFilter, windowFloor);
    const sample = await this.wordSample();
    // The cut sorts the places of the rows, and then reads the word list of each row that stays. With the lists in the
    // sort, 3,000 of them passed work_mem, and the sort went to the disk.
    const ranked = (since: string) => sample
      ? `(SELECT ctid AS place FROM memory_chunks WHERE ${where}${since} ORDER BY mtime DESC, chunk_id LIMIT ${FTS_RANK_CAP}) newest
                     JOIN memory_chunks r ON r.ctid = newest.place`
      : `memory_chunks r WHERE ${where}`;
    // `seen` is the number of the matches that the rank took. OFFSET 0 ranks each list before the count, because the
    // count keeps its input: 3,000 lists passed work_mem and wrote 1,593 blocks to the disk.
    const sql = (since: string) => `SELECT c.chunk_id, c.item_id, c.source_type, c.title, c.text, c.chunk_type, c.project_path, c.file_path, c.mtime, s.rank, s.seen
                 FROM (
                   SELECT place, rank, mtime, seen,
                          (rank / NULLIF(max(rank) OVER (), 0))
                          * (CASE WHEN chunk_type LIKE 'subagent%' THEN 0.4
                                  WHEN chunk_type LIKE 'tool_result%' OR chunk_type = 'harness' THEN 0.5
                                  ELSE 1.0 END)
                          + 0.15 * exp(-LEAST(GREATEST($${nowParam}::double precision - COALESCE(mtime, 0), 0) / (14.0 * 86400000), 60))
                          + 0.10 * (COALESCE(NULLIF(substring(chunk_type from 'imp([0-9])'), '')::int, 1) / 5.0) AS score
                   FROM (
                     SELECT *, count(*) OVER () AS seen FROM (
                       SELECT r.ctid AS place, r.chunk_type, r.mtime, ts_rank(r.tsv, to_tsquery('english',$3), 1) AS rank
                       FROM ${ranked(since)} OFFSET 0
                     ) scored
                     ORDER BY rank DESC
                     LIMIT $${capParam}
                   ) cand
                 ) s
                 JOIN memory_chunks c ON c.ctid = s.place AND c.tenant = $1
                 ORDER BY s.score DESC, s.mtime DESC NULLS LAST
                 LIMIT $${limitParam}`;
    let rows: any[];
    try {
      // The newest FTS_RANK_CAP matches are the same with a start time and without one. When fewer than that come back
      // after the start time, their count gives an earlier one. After that, the search reads the matches of all times.
      const run = async (select: string, rank: string, all = false) => {
        params[1] = select;
        params[2] = rank;
        const words = select.split(/:\*(?: [&|] )?/).filter(Boolean);
        const estimate = sample ? { estimate: estimatedMatches(words, all, sample), sampled: sample.chunks, words: words.length, all } : {};
        /** The newest `percent` of the chunks: its rows when they hold enough matches, and the number of the matches. */
        const newest = async (percent: number | undefined): Promise<{ rows?: any[]; seen: number }> => {
          const start = percent === undefined ? undefined : sample?.times[percent - 1];
          if (start === undefined || start <= (windowFloor ?? 0)) return { seen: 0 };
          const recent = await this.timedSearch(sql(` AND mtime >= $${params.length + 1}`), [...params, start], { ...estimate, percent });
          const seen = Number(recent[0]?.seen ?? 0);
          return seen >= FTS_RANK_CAP ? { rows: recent, seen } : { seen };
        };
        const percent = sample && !projectIdFilter ? startPercent(words, all, sample) : undefined;
        const first = await newest(percent);
        if (first.rows) return first.rows;
        const second = percent !== undefined && first.seen > 0 ? await newest(widerPercent(percent, first.seen)) : first;
        return second.rows ?? this.timedSearch(sql(''), [...params], estimate);
      };
      // Each attempt is wider than the one before it. The next one runs when
      // fewer than 3 rows came back:
      //   1. all the terms (R7), for a query of 2 to 4 words;
      //   2. any of the selective terms (#60);
      //   3. any term.
      // An OR attempt ranks by every term, so a chunk that also holds the
      // common words of the query keeps the rank that those words give.
      rows = andTsq ? await run(andTsq, andTsq, true) : [];
      if (rows.length < 3) {
        const narrowTsq = sample ? await this.selectiveTsQuery(orTsq, sample) : orTsq;
        rows = await run(narrowTsq, orTsq);
        if (narrowTsq !== orTsq && rows.length < 3) rows = await run(orTsq, orTsq);
      }
      // Typo tolerance: keyword FTS found nothing → fall back to a pg_trgm
      // word-similarity match so a misspelling ("revenucat", "postgress") still
      // finds the right sessions. Uses idx_chunks_text_trgm via the `<%` operator.
      // Best-effort: if pg_trgm/the index isn't present it throws and we keep the
      // empty FTS result (search never breaks for lack of the extension).
      const tq = query.trim();
      if (rows.length === 0 && tq) {
        try {
          const tp: unknown[] = [this.t, tq];
          let tw = `tenant=$1 AND $2 <% text`;
          if (sourceTypes && sourceTypes.length > 0) { tp.push(sourceTypes); tw += ` AND source_type = ANY($${tp.length})`; }
          if (projectIdFilter) { tp.push(`%${PgStore.likeLiteral(projectIdFilter)}%`); tw += ` AND project_path ILIKE $${tp.length}`; }
          if (windowFloor !== undefined) { tp.push(windowFloor); tw += ` AND mtime >= $${tp.length}`; }
          tp.push(topK * 5);
          rows = await this.tx(async (client: any) => {
            // Bound the trigram scan: a typo whose trigrams are common ("keyclock"
            // → key/loc/ock everywhere) can match a huge candidate set and take
            // 10s+. Cap at 2.5s — if it can't surface a close match fast, return
            // nothing rather than hang the request (measured: 16s without this).
            await client.query(`SET LOCAL statement_timeout = '2500ms'`);
            // The index scan is never the cost — it returns candidates in
            // 60-140ms. What follows it is: a heap fetch, a word_similarity()
            // and the author_visibility subquery PER CANDIDATE. Measured on
            // production, as the app role, ranking every candidate:
            //
            //   kubernets   7,719 candidates   2,391 ms
            //   keyclock   19,707              6,073 ms
            //   revenucat  25,553              7,903 ms
            //   postgress  50,942             13,733 ms
            //
            // Four of those five blow the 2.5s cap, and the cap discards the
            // whole query — so the typo fallback returned NOTHING for exactly
            // the common words people mistype.
            //
            // Two bounds, because they fix different halves. The threshold
            // drops candidates that are merely trigram-adjacent (keyclock:
            // 19,707 to 3,312). It cannot help a typo whose neighbours are
            // real: "postgress" still finds 12,562 genuine "postgres" rows at
            // any threshold. So the candidate set is capped as well.
            await client.query(`SET LOCAL pg_trgm.word_similarity_threshold = 0.7`);
            const r = await client.query(
              `SELECT chunk_id, item_id, source_type, title, text, chunk_type, project_path, file_path, mtime,
                      word_similarity($2, text) AS rank
               FROM (
                 SELECT chunk_id, item_id, source_type, title, text, chunk_type, project_path, file_path, mtime
                   FROM memory_chunks WHERE ${tw}
                  LIMIT ${TRGM_CANDIDATE_CAP}
               ) c
               ORDER BY rank DESC, mtime DESC NULLS LAST
               LIMIT $${tp.length}`, tp);
            return r.rows;
          });
        } catch { /* pg_trgm/index absent, or scan hit the 2.5s cap — keep plain-FTS result */ }
      }
    } catch (e) {
      // A malformed tsquery from user input must degrade to "no results", but
      // the error still has to be visible — a silent catch here once hid a
      // ranking-SQL bug (exp underflow) as "search returns nothing" in prod.
      const { createLogger } = await import('../logger.js');
      createLogger('pg').warn({ err: e }, 'searchFTS query failed — returning no results');
      return [];
    }

    return groupChunks([...await named, ...rows], topK);
  }

  /**
   * The sessions whose name holds the words of a search. It does not throw.
   */
  private async namedSessions(q: string, topK: number, sourceTypes: readonly string[] | undefined, projectIdFilter: string | undefined, windowFloor: number | undefined): Promise<any[]> {
    if (!q || (sourceTypes && !sourceTypes.includes('session'))) return [];
    const np: unknown[] = [this.t, `%${PgStore.likeLiteral(q)}%`];
    // Match a user-assigned name OR the tool's native title (Claude ai-title,
    // OpenCode session.title). The display title prefers the user name.
    let nwhere = `mm.source_type='session'`;
    if (projectIdFilter) { np.push(`%${PgStore.likeLiteral(projectIdFilter)}%`); nwhere += ` AND mm.project_path ILIKE $${np.length}`; }
    if (windowFloor !== undefined) { np.push(windowFloor); nwhere += ` AND mm.mtime >= $${np.length}`; }
    np.push(topK);
    try {
      return await this.qr(
        `SELECT sm.session_id AS chunk_id, sm.session_id AS item_id, 'session' AS source_type,
                COALESCE(NULLIF(sm.user_title,''), sm.tool_title) AS title,
                COALESCE(NULLIF(sm.user_title,''), sm.tool_title) AS text,
                CASE WHEN sm.user_title ILIKE $2 THEN 'user:title' ELSE 'tool:title' END AS chunk_type,
                mm.project_path, mm.file_path, mm.mtime, 1.0 AS rank
         FROM (
           -- idx_session_titles holds these columns. Its condition and its order are here, because Postgres
           -- gives the row policy most of the cost of each plan, and then sees no difference between the two.
           SELECT session_id, user_title, tool_title FROM session_metadata
            WHERE tenant=$1 AND (user_title ILIKE $2 OR tool_title ILIKE $2) AND (user_title <> '' OR tool_title <> '')
            ORDER BY tenant, session_id
         ) sm
         JOIN memory_metadata mm ON mm.tenant=$1 AND mm.id=sm.session_id
         WHERE ${nwhere}
         ORDER BY mm.mtime DESC NULLS LAST
         LIMIT $${np.length}`, np);
    } catch (e) {
      const { createLogger } = await import('../logger.js');
      createLogger('pg').warn({ err: e }, 'the search by session name failed — the results have no named sessions');
      return [];
    }
  }

  /**
   * The rows of a statement that ranks. A slow one logs its estimate of the matches, and the steps of its plan after the
   * answer (`slow-plan.ts`). The estimate and the real count of the plan say if the sample of the words is right (#95).
   */
  private async timedSearch(sql: string, params: unknown[], chosen: Record<string, number | boolean | undefined>): Promise<any[]> {
    const began = performance.now();
    const rows = await this.qr(sql, params);
    const ms = Math.round(performance.now() - began);
    void slowPlan(ms, (prefix) => this.qr(prefix + sql, params)).then(
      (steps) => { if (steps) searchLog.info({ ms, ...chosen, steps }, 'the plan of a slow search'); },
      (err) => searchLog.warn({ err }, 'the plan of a slow search is not readable'));
    return rows;
  }

  /** The word frequencies of the chunks this viewer can search, or null when the read failed. */
  private async wordSample(): Promise<WordSample | null> {
    try {
      return await cachedSample(JSON.stringify([this.databaseUrl, this.t, viewerGuc()]),
        async () => {
          const query = (sql: string, params: unknown[]) => this.qr(sql, params);
          if (!INDEX_CHECKED.has(this.databaseUrl)) {
            INDEX_CHECKED.add(this.databaseUrl);
            if (!(await searchUsesIndex(query))) {
              const { createLogger } = await import('../logger.js');
              createLogger('pg').warn('search reads every chunk of the tenant: ts_match_vq is not LEAKPROOF. Run leakproof-search-operators.sql as a superuser');
            }
          }
          return sampleWords(query, this.t);
        }, Date.now(), sharedRedis());
    } catch (e) {
      const { createLogger } = await import('../logger.js');
      createLogger('pg').warn({ err: e }, 'word sample failed — the search ranks every match');
      return null;
    }
  }

  /** The OR query with its selective terms only (`#60`). */
  private async selectiveTsQuery(orTsq: string, sample: WordSample): Promise<string> {
    const terms = orTsq.split(' | ');
    if (terms.length < 2) return orTsq;
    const rows = await this.qr(
      `SELECT to_tsquery('english', t)::text AS q FROM unnest($1::text[]) WITH ORDINALITY AS u(t, i) ORDER BY i`, [terms]);
    return selectiveTerms(terms.map((term, i) => ({ term, tsquery: rows[i].q })), sample).join(' | ') || orTsq;
  }

  async topImportantChunks(opts: Args<'topImportantChunks'>[0] = {}): Promise<MemorySearchResult[]> {
    const { limit = 10, minImportance = 4, projectIdFilter, sourceTypes } = opts;
    // Select by the classifier's tag, not by keyword. `imp` is parsed out of
    // chunk_type ('…:decision:imp5') and used both to filter (>= minImportance)
    // and to order — so wake-up returns the genuinely highest-importance
    // memories, newest-first, regardless of what words they contain.
    const importance = `COALESCE(NULLIF(substring(c.chunk_type from 'imp([0-9])'), '')::int, 0)`;
    const params: unknown[] = [this.t, limit];
    // The level is a literal: the planner takes the partial index
    // idx_chunks_important_project only for a level that it can compare with 4.
    const important = `c.tenant=$1 AND ${importance} >= ${Math.trunc(Number(minImportance)) || 0}`;
    let ofSource = '';
    if (sourceTypes && sourceTypes.length > 0) { params.push(sourceTypes); ofSource = ` AND c.source_type = ANY($${params.length})`; }
    const newest = 'ORDER BY imp DESC, mtime DESC LIMIT $2';
    const columns = `c.chunk_id, c.item_id, c.source_type, c.title, c.text, c.chunk_type, c.project_path, c.file_path, c.mtime, ${importance} AS imp`;
    let sql = `SELECT ${columns} FROM memory_chunks c WHERE ${important}${ofSource} ${newest}`;
    if (projectIdFilter) {
      params.push(`%${PgStore.likeLiteral(projectIdFilter)}%`);
      // The paths come one by one from the index, then the newest chunks of each path that
      // matches. A filter on the rows read every chunk of the account: 3.1 s in the median (#95).
      const nextPath = (after: string) =>
        `SELECT c.project_path FROM memory_chunks c WHERE ${important}${after} ORDER BY c.project_path LIMIT 1`;
      sql = `WITH RECURSIVE paths(path) AS (
               (${nextPath('')})
               UNION ALL
               SELECT (${nextPath(' AND c.project_path > paths.path')}) FROM paths WHERE paths.path IS NOT NULL
             )
             SELECT ${columns}
               FROM (SELECT found.* FROM paths CROSS JOIN LATERAL (
                       SELECT c.chunk_id, ${importance} AS imp, c.mtime FROM memory_chunks c
                        WHERE ${important} AND c.project_path = paths.path${ofSource} ${newest}) found
                      WHERE paths.path ILIKE $${params.length} ${newest}) best
               JOIN memory_chunks c ON c.tenant=$1 AND c.chunk_id=best.chunk_id
              ORDER BY best.imp DESC, best.mtime DESC`;
    }
    let rows: any[];
    try { rows = await this.qr(sql, params); }
    catch (e) { const { createLogger } = await import('../logger.js'); createLogger('pg').warn({ err: e }, 'topImportantChunks failed'); return []; }
    // No item grouping: distinct high-importance facts (several per session is fine).
    return rows.map((r) => ({
      itemId: r.item_id, sourceType: r.source_type as SourceType, title: r.title, text: r.text,
      score: 1, chunkType: r.chunk_type, projectPath: r.project_path, filePath: r.file_path, mtime: r.mtime,
      matchedChunks: [{ chunkType: r.chunk_type, text: r.text, score: 1 }],
    }));
  }

  /**
   * Re-run the current classifier over already-indexed chunks (the reclassify
   * sweep). Keyset-paginated so it streams the whole table without holding it in
   * memory; only rows whose tag actually changed are written. Idempotent — a
   * second run after the first catches up is a no-op. Skips subagent/tool_result
   * (never classified). Returns {scanned, updated}.
   */
  async reclassifyChunks(batch = 2000): Promise<{ scanned: number; updated: number }> {
    const { reclassifyChunkType } = await import('../memory-classifier.js');
    // Maintenance sweep, so it runs as the worker/system context: the tag is a
    // pure function of the chunk text, and the sweep must reach EVERY chunk in
    // the tenant — other members' rows are invisible to a named viewer, and an
    // UPDATE of a legacy NULL-author row fails the author_write_update WITH
    // CHECK (the row stays NULL-authored). Tenant isolation is unaffected.
    // See runUnrestricted.
    return runUnrestricted(async () => {
      let scanned = 0, updated = 0, lastId = '';
      for (;;) {
        const rows = await this.qr(
          `SELECT chunk_id, chunk_type, text FROM memory_chunks
           WHERE tenant=$1 AND chunk_id > $2 AND chunk_type NOT LIKE 'subagent%' AND chunk_type NOT IN ('tool_result', 'harness')
           ORDER BY chunk_id LIMIT $3`, [this.t, lastId, batch]);
        if (rows.length === 0) break;
        const changed: Array<[string, string]> = [];
        for (const r of rows) {
          scanned++;
          lastId = r.chunk_id;
          // The other requests of the process get their turn during a batch.
          if (scanned % 200 === 0) await new Promise((next) => setImmediate(next));
          const nt = reclassifyChunkType(r.chunk_type, r.text);
          if (nt !== r.chunk_type) changed.push([r.chunk_id, nt]);
        }
        if (changed.length) {
          await this.tx(async (client) => {
            await client.query(
              `UPDATE memory_chunks c SET chunk_type=n.chunk_type
                 FROM unnest($2::text[], $3::text[]) AS n(chunk_id, chunk_type)
                WHERE c.tenant=$1 AND c.chunk_id=n.chunk_id`,
              [this.t, changed.map(([id]) => id), changed.map(([, nt]) => nt)]);
          });
          updated += changed.length;
        }
      }
      return { scanned, updated };
    });
  }

  async countItemChunks(sourceType: string, itemId: string): Promise<number> {
    return (await this.oneRo(`SELECT COUNT(*)::int AS n FROM memory_chunks WHERE tenant=$1 AND source_type=$2 AND item_id=$3`, [this.t, sourceType, itemId])).n;
  }

  async itemsWithChunks(sourceType: string, itemIds: readonly string[]): Promise<Set<string>> {
    if (itemIds.length === 0) return new Set();
    const rows = await this.qr(
      `SELECT i.id FROM unnest($3::text[]) AS i(id)
        WHERE EXISTS (SELECT 1 FROM memory_chunks WHERE tenant=$1 AND source_type=$2 AND item_id=i.id)`, [this.t, sourceType, itemIds]) as any[];
    return new Set(rows.map((r) => r.id));
  }

  async getFTSCount(): Promise<number> {
    return (await this.oneRo(`SELECT COALESCE(SUM(chunks), 0)::int AS count FROM chunk_totals WHERE tenant=$1`, [this.t])).count;
  }
  /** Approximate bytes this tenant actually STORES (chunk text + previews +
   *  the rendered conversation cache). This is the free tier's storage meter:
   *  measuring reality, not accumulating traffic, is what keeps a re-shipped
   *  session from counting twice and a wiped account from staying "full".
   *  Callers cache it — the sums scan the tenant's rows. */
  async approxStoredBytes(): Promise<number> {
    const chunks = `(SELECT COALESCE(SUM(length(text)),0)::bigint FROM memory_chunks WHERE tenant=$1)`;
    try {
      // #11: an object-backed row has an empty content_json, so its body length
      // is kept in content_bytes. Summing both keeps the storage meter honest
      // whether the bytes sit in the table or in the bucket.
      return Number((await this.oneRo(
        `SELECT ${chunks} + (SELECT COALESCE(SUM(CASE WHEN content_bytes > 0 THEN content_bytes ELSE length(content_json) END),0)::bigint FROM content_cache WHERE tenant=$1) AS b`, [this.t],
      ))?.b ?? 0);
    } catch {
      // The table shape differs on old deployments: the chunks alone still meter.
      return Number((await this.oneRo(`SELECT ${chunks} AS b`, [this.t]))?.b ?? 0);
    }
  }
  /** The parsed query of each topic, and one query that matches any of them. */
  private async topicQueries(topics: readonly string[]): Promise<[string[], string]> {
    const rows = await this.qr(
      `SELECT to_tsquery('english', t.tsq)::text AS tsq FROM unnest($1::text[]) WITH ORDINALITY AS t(tsq, ord) ORDER BY t.ord`, [topics]);
    const parsed = rows.map((r: any) => r.tsq as string);
    return [parsed, parsed.filter(Boolean).map((q) => `(${q})`).join(' | ')];
  }

  async topicSessions(keywords: readonly string[], samples: number): Promise<TopicSessions[]> {
    const topics = keywords.flatMap((topic) => {
      const tsq = orPrefixTsQuery(topic);
      return tsq ? [{ topic, tsq }] : [];
    });
    if (topics.length === 0) return [];
    // One read of the chunks that match any topic, and the topics of each chunk
    // beside it. One read for each of 22 topics ran the visibility check of a
    // chunk up to 22 times: 6.5 s and 3.3 million blocks for 10,000 sessions.
    const rows = await this.qr(
      `SELECT m.ord, m.item_id, m.n, c.project_path, left(COALESCE(NULLIF(c.text, ''), c.title), 1000) AS text
         FROM (SELECT ord, item_id, newest[2] AS chunk_id, newest[1] AS at, n FROM (
                 SELECT g.*, count(*) OVER (PARTITION BY ord)::int AS n,
                        row_number() OVER (PARTITION BY ord ORDER BY newest[1] DESC, item_id) AS place
                   FROM (SELECT k.ord::int AS ord, item_id, max(ARRAY[lpad(mtime::text, 20, '0'), chunk_id]) AS newest
                           FROM memory_chunks
                          CROSS JOIN LATERAL (SELECT ord FROM unnest($2::tsquery[]) WITH ORDINALITY AS q(tsq, ord) WHERE tsv @@ q.tsq) k
                          WHERE tenant=$1 AND source_type='session' AND tsv @@ $3::tsquery
                          GROUP BY k.ord, item_id) g) ranked
                WHERE place <= $4) m
         JOIN memory_chunks c ON c.tenant=$1 AND c.chunk_id=m.chunk_id
        ORDER BY m.ord, m.at DESC, m.item_id`,
      [this.t, ...(await this.topicQueries(topics.map((t) => t.tsq))), samples]) as any[];
    const found: TopicSessions[] = topics.map(({ topic }) => ({ topic, sessionCount: 0, samples: [] }));
    for (const r of rows) {
      const topic = found[r.ord - 1]!;
      topic.sessionCount = r.n;
      topic.samples.push({ id: r.item_id, project: r.project_path, text: r.text ?? '' });
    }
    return found;
  }

  async countDistinctItemsMatching(query: string, options: Args<'countDistinctItemsMatching'>[1] = {}): Promise<number> {
    const tsq = orPrefixTsQuery(query);
    if (!tsq) return 0;
    const params: unknown[] = [this.t, tsq];
    let sql = `SELECT COUNT(DISTINCT item_id)::int AS n FROM memory_chunks WHERE tenant=$1 AND tsv @@ to_tsquery('english',$2)`;
    if (options.sourceTypes && options.sourceTypes.length > 0) { params.push(options.sourceTypes); sql += ` AND source_type = ANY($${params.length})`; }
    if (options.projectFilter) { params.push(`%${PgStore.likeLiteral(options.projectFilter)}%`); sql += ` AND project_path LIKE $${params.length}`; }
    // `beforeMs` counts matches OLDER than the free tier's window — the
    // `locked_older` figure the upgrade banner shows.
    if (options.beforeMs && Number.isFinite(options.beforeMs)) { params.push(options.beforeMs); sql += ` AND mtime < $${params.length}`; }
    try { return (await this.oneRo(sql, params))?.n ?? 0; } catch { return 0; }
  }

  // ── tombstones / purge ──
  async addTombstone(sessionId: string): Promise<void> {
    await this.q(`INSERT INTO session_tombstones (tenant, session_id, deleted_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
      [this.t, sessionId, Date.now()]);
  }
  async listSessionTimes(): Promise<Array<{ id: string; mtime: number }>> {
    return this.qrWide(`SELECT id, mtime FROM memory_metadata WHERE tenant=$1 AND source_type='session' ORDER BY mtime DESC`, [this.t],
      { id: 'text', mtime: 'number' });
  }
  async listTombstones(): Promise<Array<{ session_id: string; deleted_at: number }>> {
    const rows = await this.qrWide(`SELECT session_id, deleted_at FROM session_tombstones WHERE tenant=$1`, [this.t],
      { session_id: 'text', deleted_at: 'number' }, { primary: true });
    return rows.map((r: any) => ({ session_id: r.session_id, deleted_at: Number(r.deleted_at) }));
  }
  /**
   * Which of THESE sessions are tombstoned.
   *
   * The ingest asks one question of this table — "is anything in the payload
   * already deleted?" — and answered it by reading every tombstone the tenant
   * ever wrote, on every push. That read has no upper bound and grows for the
   * life of the account, so a tenant who deletes a million sessions pays a
   * million rows on every subsequent sync. Bounded by the batch instead.
   */
  async tombstonedAmong(sessionIds: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    const ids = [...new Set(sessionIds.filter(Boolean))];
    if (ids.length === 0) return out;
    const rows = await this.q(
      `SELECT session_id FROM session_tombstones WHERE tenant=$1 AND session_id = ANY($2)`,
      [this.t, ids]);
    for (const r of rows) out.add(r.session_id);
    return out;
  }
  async tombstonedAmongAt(sessionIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const ids = [...new Set(sessionIds.filter(Boolean))];
    if (ids.length === 0) return out;
    const rows = await this.q(
      `SELECT session_id, deleted_at FROM session_tombstones WHERE tenant=$1 AND session_id = ANY($2)`,
      [this.t, ids]);
    for (const r of rows) out.set(r.session_id, Number(r.deleted_at));
    return out;
  }
  async removeTombstone(sessionId: string): Promise<void> {
    await this.q(`DELETE FROM session_tombstones WHERE tenant=$1 AND session_id=$2`, [this.t, sessionId]);
  }
  async removeTombstonesMany(sessionIds: readonly string[]): Promise<string[]> {
    if (sessionIds.length === 0) return [];
    const rows = await this.q(
      `DELETE FROM session_tombstones WHERE tenant=$1 AND session_id = ANY($2) RETURNING session_id`, [this.t, sessionIds]);
    return rows.map((r: any) => r.session_id);
  }
  async sessionIds({ projectId, limit }: { projectId?: string; limit: number }): Promise<string[]> {
    const rows = projectId === undefined
      ? await this.q(`SELECT id FROM memory_metadata WHERE tenant=$1 AND source_type='session' ORDER BY mtime DESC, id LIMIT $2`, [this.t, limit])
      : await this.q(`SELECT id FROM memory_metadata WHERE tenant=$1 AND source_type='session' AND project_id=$3 ORDER BY mtime DESC, id LIMIT $2`, [this.t, limit, projectId]);
    return rows.map((r: any) => r.id);
  }
  async tombstonedWithRemains(limit: number): Promise<string[]> {
    const rows = await this.qr(
      `SELECT t.session_id FROM session_tombstones t
        WHERE t.tenant=$1 AND (
             EXISTS (SELECT 1 FROM memory_metadata x WHERE x.tenant=$1 AND x.id=t.session_id AND x.source_type='session')
          OR EXISTS (SELECT 1 FROM memory_chunks x WHERE x.tenant=$1 AND x.item_id=t.session_id AND x.source_type='session')
          OR EXISTS (SELECT 1 FROM content_cache x WHERE x.tenant=$1 AND x.id=t.session_id AND x.source_type='session')
          OR EXISTS (SELECT 1 FROM raw_sessions x WHERE x.tenant=$1 AND x.session_id=t.session_id)
          OR EXISTS (SELECT 1 FROM compute_cache x WHERE x.tenant=$1 AND x.session_id=t.session_id)
          OR EXISTS (SELECT 1 FROM session_outcome_cache x WHERE x.tenant=$1 AND x.session_id=t.session_id)
          OR EXISTS (SELECT 1 FROM secret_findings x WHERE x.tenant=$1 AND x.session_id=t.session_id))
        ORDER BY t.session_id LIMIT $2`,
      [this.t, limit]);
    return rows.map((r: any) => r.session_id);
  }
  /**
   * Replace what one device has of each toolkit source type, and delete the
   * item rows that no device has any more.
   *
   * An item row stands for every device that has it (ids carry no device), so
   * one device's inventory cannot delete a row by itself. It removes that
   * device's presence, and a row goes only when it had presence and now has
   * none. Rows are deleted child-first and parent last: a member cannot see a
   * child row once its parent is gone.
   */
  async reconcileToolkitInventory(device: string, entries: Array<{ sourceType: string; ids: string[] }>): Promise<{ removed: number }> {
    if (!device || entries.length === 0) return { removed: 0 };
    return this.tx(async (client: any) => {
      const now = Date.now();
      let removed = 0;
      const hasMemoryVectors = Boolean(
        (await client.query(`SELECT to_regclass('memory_vectors') IS NOT NULL AS present`)).rows[0]?.present,
      );
      for (const { sourceType, ids } of entries) {
        const want = [...new Set(ids.filter(Boolean))];
        const gone = (await client.query(
          `DELETE FROM toolkit_presence
            WHERE tenant=$1 AND device=$2 AND source_type=$3 AND NOT (id = ANY($4::text[]))
            RETURNING id`, [this.t, device, sourceType, want])).rows.map((r: any) => r.id as string);
        // An id this device already reported keeps its row as it is: an
        // inventory that changed by one item rewrote all of that device's
        // presence rows (about 400 on one machine), for a column nothing reads.
        if (want.length > 0) {
          await client.query(
            `INSERT INTO toolkit_presence (tenant, source_type, id, device, seen_at)
             SELECT $1, $3, x, $2, $5 FROM unnest($4::text[]) AS x
             ON CONFLICT (tenant, source_type, id, device) DO NOTHING`,
            [this.t, device, sourceType, want, now]);
        }
        if (gone.length === 0) continue;
        const orphans = (await client.query(
          `SELECT x AS id FROM unnest($3::text[]) AS x
            WHERE NOT EXISTS (SELECT 1 FROM toolkit_presence p WHERE p.tenant=$1 AND p.source_type=$2 AND p.id=x)`,
          [this.t, sourceType, gone])).rows.map((r: any) => r.id as string);
        if (orphans.length === 0) continue;
        await client.query(`DELETE FROM memory_chunks WHERE tenant=$1 AND source_type=$2 AND item_id = ANY($3::text[])`, [this.t, sourceType, orphans]);
        if (hasMemoryVectors) {
          await client.query(`DELETE FROM memory_vectors WHERE tenant=$1 AND source_type=$2 AND item_id = ANY($3::text[])`, [this.t, sourceType, orphans]);
        }
        await client.query(
          `DELETE FROM memory_links WHERE tenant=$1 AND ((source_type=$2 AND source_id = ANY($3::text[])) OR (target_type=$2 AND target_id = ANY($3::text[])))`,
          [this.t, sourceType, orphans]);
        const r = await client.query(`DELETE FROM memory_metadata WHERE tenant=$1 AND source_type=$2 AND id = ANY($3::text[])`, [this.t, sourceType, orphans]);
        removed += r.rowCount ?? 0;
      }
      return { removed };
    });
  }
  async purgeSession(sessionId: string): Promise<void> {
    await this.purgeSessionsMany([sessionId]);
  }
  /**
   * Purge a whole set of sessions in a fixed number of statements.
   *
   * The ingest handler receives the batch's tombstones together, and one call
   * per session cost 12 statements each — 650 round trips on a 50-tombstone
   * batch, inside the request that docs/SYNC-BATCH-WRITES.md holds to 15.
   * Every DELETE takes the whole id set through `= ANY($2)`, so the count is
   * 12 whatever the batch holds.
   *
   * Ids are sorted so two concurrent batches covering overlapping sessions
   * take their row locks in the same order (§5).
   */
  async purgeSessionsMany(sessionIds: string[]): Promise<void> {
    const ids = [...new Set(sessionIds.filter(Boolean))].sort();
    if (ids.length === 0) return;
    // ONE transaction for the whole purge. Each `this.q` opens its own — a
    // connect, a BEGIN, the GUCs and a COMMIT per statement, so twelve DELETEs
    // cost 55 round trips. It also decides the correctness: a purge that failed
    // on statement seven left the session's metadata gone and its chunks in
    // place, and orphaned chunks keep answering searches for a deleted session.
    // Either every table loses the session or none does.
    //
    // A table absent from this deployment is skipped by the one existence
    // lookup below. Catching the error per statement cannot work inside a
    // transaction: the first failure aborts it and every later statement
    // returns 25P02.
    //
    // THE PARENT ROW GOES LAST. raw_sessions, compute_cache and
    // session_outcome_cache are visible to a member only through a visible
    // memory_metadata row (author_visibility). With the parent deleted first,
    // their DELETEs matched nothing and raised nothing: on one tenant 392
    // deleted sessions kept their archives, and self-heal rebuilt them. The
    // archive objects those rows name were never deleted either.
    const statements: Array<[table: string, sql: string]> = [
      ['memory_chunks', `DELETE FROM memory_chunks WHERE tenant=$1 AND item_id = ANY($2) AND source_type='session'`],
      // memory_vectors is written by the vector store but carries its own text
      // column returned by semantic search — without this a deleted session
      // keeps surfacing in vector results. It is absent when no embedder was
      // ever configured.
      ['memory_vectors', `DELETE FROM memory_vectors WHERE tenant=$1 AND item_id = ANY($2) AND source_type='session'`],
      ['secret_findings', `DELETE FROM secret_findings WHERE tenant=$1 AND session_id = ANY($2)`],
      ['session_metadata', `DELETE FROM session_metadata WHERE tenant=$1 AND session_id = ANY($2)`],
      ['compute_cache', `DELETE FROM compute_cache WHERE tenant=$1 AND session_id = ANY($2)`],
      ['session_outcome_cache', `DELETE FROM session_outcome_cache WHERE tenant=$1 AND session_id = ANY($2)`],
      ['memory_links', `DELETE FROM memory_links WHERE tenant=$1 AND ((source_type='session' AND source_id = ANY($2)) OR (target_type='session' AND target_id = ANY($2)))`],
    ];
    const keys = await this.tx(async (client: any) => {
      const present = new Set<string>();
      const names = [...statements.map(([t]) => t), 'raw_sessions', 'content_cache', 'memory_metadata'];
      const reg = await client.query(
        `SELECT n FROM unnest($1::text[]) AS n WHERE to_regclass(n) IS NOT NULL`, [names]);
      for (const r of reg.rows) present.add(r.n);
      for (const [table, sql] of statements) {
        if (present.has(table)) await client.query(sql, [this.t, ids]);
      }
      let objectKeys: string[] = [];
      if (present.has('raw_sessions')) {
        // The DELETE returns the keys, so this costs ONE round trip. Reading them
        // with a separate SELECT first cost two, and the retention sweeps
        // (retention.ts calls this in three places) run it over large sets: the
        // extra query per row timed out the idempotency test, which sweeps 200
        // seeded sessions twice, at 15s on a Windows runner.
        const purged = await client.query(
          `DELETE FROM raw_sessions WHERE tenant=$1 AND session_id = ANY($2) RETURNING object_key`,
          [this.t, ids]);
        objectKeys = purged.rows.map((r: any) => r.object_key).filter(Boolean) as string[];
      }
      if (present.has('content_cache')) {
        // #11: the cached envelopes are objects when a bucket is configured, and
        // a deleted row is what named them. RETURNING makes this one round trip;
        // the objects go after COMMIT with the archive ones.
        const purged = await client.query(
          `DELETE FROM content_cache WHERE tenant=$1 AND id = ANY($2) AND source_type='session' RETURNING object_key`,
          [this.t, ids]);
        objectKeys = objectKeys.concat(purged.rows.map((r: any) => r.object_key).filter(Boolean));
        objectKeys = objectKeys.concat(await this.deleteSessionTails(client, [...ids, ...ids.map(rebuildTailId), ...ids.map(repairTailId)]));
      }
      if (present.has('memory_metadata')) {
        await client.query(
          `DELETE FROM memory_metadata WHERE tenant=$1 AND id = ANY($2) AND source_type='session'`, [this.t, ids]);
      }
      return objectKeys;
    });
    // The objects go after the rows are COMMITTED: a row is what authorizes
    // and what every read consults, so an object left behind serves nobody,
    // while a row pointing at a deleted object would fail every read of that
    // session. Inside the ingest transaction that means after its COMMIT.
    await this.deleteObjectsAfterCommit(keys);
  }
  /** Tombstone a whole set of sessions in one statement, whatever its size. */
  async addTombstonesMany(sessionIds: string[]): Promise<void> {
    const ids = [...new Set(sessionIds.filter(Boolean))].sort();
    if (ids.length === 0) return;
    // unnest() carries the ids as ONE array parameter, so the statement holds
    // three bind parameters for any batch and never meets the 65535 limit.
    await this.q(
      `INSERT INTO session_tombstones (tenant, session_id, deleted_at)
       SELECT $1, s, $3 FROM unnest($2::text[]) AS s
       ON CONFLICT DO NOTHING`,
      [this.t, ids, Date.now()]);
  }

  // ── raw session archive (shrink-protected — see memory-store.ts) ──
  /**
   * What the archive already holds for these sessions, in one query.
   *
   * putRawSession reads this per call to decide unchanged / shrink-protected,
   * and the ingest calls it once per session — the last per-session round trip
   * left in the batch path. Fetching it for the whole batch and handing it back
   * through `known` removes it. See docs/SYNC-BATCH-WRITES.md §4.
   */
  async rawSessionMetaMany(sessionIds: string[]): Promise<Map<string, { size: number; mtime: number; project_id: string }>> {
    const out = new Map<string, { size: number; mtime: number; project_id: string }>();
    if (sessionIds.length === 0) return out;
    const rows = await this.q(
      `SELECT session_id, size, mtime, project_id FROM raw_sessions WHERE tenant=$1 AND session_id = ANY($2) AND ${HAS_ARCHIVE}`,
      [this.t, sessionIds]);
    for (const r of rows) out.set(r.session_id, { size: Number(r.size), mtime: Number(r.mtime), project_id: r.project_id });
    return out;
  }

  async putRawSession(sessionId: string, tool: string, mtime: number, gz: Buffer, uncompressedSize: number, projectId = '', projectPath = '', known?: { size: number; mtime: number; project_id: string } | null): Promise<'stored' | 'shrink-protected' | 'unchanged'> {
    return this.storeRaw(sessionId, tool, mtime, { gz }, uncompressedSize, projectId, projectPath, known);
  }
  /**
   * Record an archive the client uploaded straight to object storage, under a
   * key this server issued. Same shrink rule as putRawSession. On any result
   * but 'stored' the row does not name the object, so the caller deletes it.
   */
  async putRawSessionObject(sessionId: string, tool: string, mtime: number, objectKey: string, uncompressedSize: number, projectId = '', projectPath = '', known?: { size: number; mtime: number; project_id: string } | null): Promise<'stored' | 'shrink-protected' | 'unchanged'> {
    return this.storeRaw(sessionId, tool, mtime, { objectKey }, uncompressedSize, projectId, projectPath, known);
  }
  private async storeRaw(sessionId: string, tool: string, mtime: number, src: { gz: Buffer } | { objectKey: string }, uncompressedSize: number, projectId: string, projectPath: string, known: { size: number; mtime: number; project_id: string } | null | undefined): Promise<'stored' | 'shrink-protected' | 'unchanged'> {
    // `known` is the prefetched row for this session when the caller already
    // read the batch's archive metadata. `undefined` means it did not, and the
    // read happens here; `null` means it did and there is no row.
    const existing = known !== undefined
      ? known
      : await this.one(`SELECT size, mtime, project_id FROM raw_sessions WHERE tenant=$1 AND session_id=$2 AND ${HAS_ARCHIVE}`, [this.t, sessionId]);
    if (existing) {
      // Fill a missing project id even when the capture is unchanged/shrunk, so a
      // legacy archive becomes self-sufficient the next time it's re-synced.
      if (projectId && !existing.project_id) {
        await this.q(`UPDATE raw_sessions SET project_id=$3, project_path=$4 WHERE tenant=$1 AND session_id=$2`, [this.t, sessionId, projectId, projectPath]);
      }
      if (Number(existing.size) === uncompressedSize && Number(existing.mtime) >= intMs(mtime)) return 'unchanged';
      if (uncompressedSize < Number(existing.size)) return 'shrink-protected';
    }
    // UNRESTRICTED, because this row is written BEFORE its parent exists.
    //
    // THE PRODUCTION FAILURE. raw_sessions carries a RESTRICTIVE
    // `author_visibility` policy FOR SELECT whose USING requires a VISIBLE
    // memory_metadata session row. PostgreSQL applies a SELECT policy's USING as
    // the WITH CHECK of an `INSERT … ON CONFLICT DO UPDATE` — the resulting row
    // must still be visible to the writer — so writing this child before its
    // parent row exists fails with
    //
    //   42501: new row violates row-level security policy "author_visibility"
    //          for table "raw_sessions"
    //
    // and the whole ingest request 500s, so the user's sync never completes.
    // The ingest MUST write the archive first: the envelope is derived from
    // these bytes and its first prompt becomes the metadata row's title, so the
    // order cannot simply be swapped.
    //
    // Elevating the WRITE is the same remedy code_* already uses, with the same
    // safety argument: raw_sessions carries NO author-write-guard (see the guard
    // list in pg-schema.ts), tenant isolation is untouched — app.tenant comes
    // from a separate context — and reads keep the member's real viewer, so this
    // makes nothing newly visible to anyone. See runUnrestricted.
    // The bytes go to object storage when one is configured, and the row keeps
    // the key. The object is written FIRST: a row that names an object which
    // was never stored breaks every later read, and an object with no row
    // costs storage and breaks nothing.
    //
    // Every write goes to a NEW key. The ingest calls this inside its one
    // transaction, and with one key per session the PUT replaced the bytes the
    // committed row named before the row itself was committed: a request that
    // then rolled back kept the old row's size and mtime over the new bytes.
    // With a key of its own, a rollback leaves the committed row and its object
    // exactly as they were, and the new object is an orphan. The object the row
    // named before is deleted only after this row is committed.
    //
    // The key is derived from this.t, the tenant this store was opened with.
    // Nothing a request supplies reaches it.
    let objectKey = 'objectKey' in src ? src.objectKey : '';
    const gz = 'gz' in src ? src.gz : null;
    if (!gz && !objectKey) throw new Error(`the archive of session ${sessionId} has no bytes and no object key`);
    if (gz) {
      const objects = getObjectStore();
      // A small archive of an ingest is committed in its row first; see ROW_FIRST_MAX_BYTES.
      if (objects && !(this.pinned && gz.length <= ROW_FIRST_MAX_BYTES)) {
        objectKey = rawObjectKey(this.t, sessionId, randomBytes(8).toString('hex'));
        await objects.put(objectKey, gz);
      }
    }
    // `prev` reads the key this write supersedes, in the same statement and so
    // from the statement's snapshot. A writer that committed a newer key after
    // that snapshot leaves its object orphaned, never deleted: every write has a
    // key of its own, so a key that this row no longer names is named by no row.
    const capturedAt = Date.now();
    const written = await runUnrestricted(() => this.q(
      `WITH prev AS (
         SELECT object_key FROM raw_sessions WHERE tenant=$1 AND session_id=$2
       )
       INSERT INTO raw_sessions (tenant, session_id, tool, mtime, size, gz, object_key, captured_at, project_id, project_path)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (tenant, session_id) DO UPDATE SET
         tool=excluded.tool, mtime=excluded.mtime, size=excluded.size,
         gz=excluded.gz, object_key=excluded.object_key, captured_at=excluded.captured_at, check_version='',
         project_id=CASE WHEN excluded.project_id <> '' THEN excluded.project_id ELSE raw_sessions.project_id END,
         project_path=CASE WHEN excluded.project_path <> '' THEN excluded.project_path ELSE raw_sessions.project_path END
       RETURNING (SELECT object_key FROM prev) AS prev_key`,
      [this.t, sessionId, tool, intMs(mtime), uncompressedSize, objectKey ? null : gz, objectKey, capturedAt, projectId, projectPath]));
    const prevKey: string = written[0]?.prev_key ?? '';
    if (prevKey && prevKey !== objectKey) await this.deleteObjectsAfterCommit([prevKey]);
    if (gz && !objectKey && getObjectStore()) {
      let held: Buffer | undefined = gz;
      const move = () => this.moveRawArchive(sessionId, { capturedAt, size: uncompressedSize, mtime: intMs(mtime) }, held);
      await this.afterCommit(async () => { await this.moveEach([move]); }, { bytes: gz.length, drop: () => { held = undefined; } });
    }
    return 'stored';
  }
  /**
   * Every read skips such a row, so the session keeps all that it had. The row is visible through its session, so the
   * caller writes the session first. One statement: a change of the viewer adds two (issue #123).
   */
  async dropEmptyArchiveRows(sessionIds: string[]): Promise<void> {
    await this.q(`DELETE FROM raw_sessions WHERE tenant=$1 AND session_id = ANY($2) AND NOT ${HAS_ARCHIVE}`, [this.t, sessionIds]);
  }
  /** A repaired copy over the row it was read from; see memory-store.ts. */
  async replaceRawSession(sessionId: string, read: { size: number; mtime: number }, gz: Buffer, uncompressedSize: number): Promise<boolean> {
    const objects = getObjectStore();
    const objectKey = objects ? rawObjectKey(this.t, sessionId, randomBytes(8).toString('hex')) : '';
    // The object is written first and under a new key, as in storeRaw.
    if (objects) await objects.put(objectKey, gz);
    return this.replaceRawRow(sessionId, read, objects ? null : gz, objectKey, uncompressedSize);
  }
  async replaceRawSessionStream(sessionId: string, read: { size: number; mtime: number }, bytes: AsyncIterable<Uint8Array>, size: () => number): Promise<boolean> {
    const objects = getObjectStore();
    if (!objects?.putStream) {
      const held: Uint8Array[] = [];
      for await (const b of bytes) held.push(b);
      return this.replaceRawSession(sessionId, read, Buffer.concat(held), size());
    }
    const objectKey = rawObjectKey(this.t, sessionId, randomBytes(8).toString('hex'));
    await objects.putStream(objectKey, bytes);
    return this.replaceRawRow(sessionId, read, null, objectKey, size());
  }
  private async replaceRawRow(sessionId: string, read: { size: number; mtime: number }, gz: Buffer | null, objectKey: string, uncompressedSize: number): Promise<boolean> {
    if (!gz && !objectKey) throw new Error(`the repaired archive of session ${sessionId} has no bytes and no object key`);
    const written = await runUnrestricted(() => this.q(
      `WITH prev AS (
         SELECT object_key FROM raw_sessions WHERE tenant=$1 AND session_id=$2
       )
       UPDATE raw_sessions SET gz=$5, object_key=$6, size=$7, captured_at=$8
        WHERE tenant=$1 AND session_id=$2 AND size=$3 AND mtime=$4
       RETURNING (SELECT object_key FROM prev) AS prev_key`,
      [this.t, sessionId, read.size, intMs(read.mtime), gz, objectKey, uncompressedSize, Date.now()]));
    // No row matched, so no row names the new object.
    const dead: string = written.length > 0 ? written[0].prev_key ?? '' : objectKey;
    if (dead) await this.deleteObjectsAfterCommit([dead]);
    return written.length > 0;
  }
  async rawSessionRow(sessionId: string): Promise<{ tool: string; mtime: number; size: number; project_id: string; project_path: string } | null> {
    const r = await this.one(`SELECT tool, mtime, size, project_id, project_path FROM raw_sessions WHERE tenant=$1 AND session_id=$2 AND ${HAS_ARCHIVE}`, [this.t, sessionId]);
    return r ? { tool: r.tool, mtime: Number(r.mtime), size: Number(r.size), project_id: r.project_id ?? '', project_path: r.project_path ?? '' } : null;
  }
  async rawSessionSource(sessionId: string) {
    const r = await this.one(`SELECT tool, mtime, size, gz, object_key, captured_at, project_id, project_path FROM raw_sessions WHERE tenant=$1 AND session_id=$2 AND ${HAS_ARCHIVE}`, [this.t, sessionId]);
    if (!r) return null;
    const objects = r.object_key ? getObjectStore() : null;
    if (r.object_key && !objects) throw new Error(`session ${sessionId} is archived in object storage, which this server has no configuration for`);
    const open = async (): Promise<AsyncIterable<Uint8Array>> => {
      if (objects?.getStream) return objects.getStream(r.object_key);
      return Readable.from([objects ? await objects.get(r.object_key) : r.gz as Buffer]);
    };
    return { tool: r.tool as string, mtime: Number(r.mtime), size: Number(r.size), captured_at: Number(r.captured_at), project_id: (r.project_id ?? '') as string, project_path: (r.project_path ?? '') as string, open };
  }
  async rawSessionBytes(sessionId: string): Promise<AsyncIterable<Uint8Array> | null> {
    return await (await this.rawSessionSource(sessionId))?.open() ?? null;
  }
  // Primary: fetching a raw archived session is re-processing-adjacent (and may
  // run right after a sync writes it), so keep it strongly consistent.
  async getRawSession(sessionId: string): Promise<{ tool: string; mtime: number; size: number; gz: Buffer; captured_at: number; project_id: string; project_path: string } | null> {
    const r = await this.one(`SELECT tool, mtime, size, gz, object_key, captured_at, project_id, project_path FROM raw_sessions WHERE tenant=$1 AND session_id=$2 AND ${HAS_ARCHIVE}`, [this.t, sessionId]);
    if (!r) return null;
    // Reaching this line means RLS admitted the row, which is the whole
    // authorization check: object storage has no policies, and the key that
    // addresses the object is only in this row.
    let gz: Buffer = r.gz;
    if (r.object_key) {
      const objects = getObjectStore();
      if (!objects) throw new Error(`session ${sessionId} is archived in object storage, which this server has no configuration for`);
      gz = await objects.get(r.object_key);
    }
    return { tool: r.tool, mtime: Number(r.mtime), size: Number(r.size), gz, captured_at: Number(r.captured_at), project_id: r.project_id ?? '', project_path: r.project_path ?? '' };
  }
  async *rawSessions(sessionIds: readonly string[]): AsyncGenerator<RawSessionArchive> {
    let from = 0;
    while (from < sessionIds.length) {
      // `before` is the size of the rows in front of this one, so a batch always
      // holds its first row.
      const rows = await this.q(
        `SELECT session_id, tool, mtime, size, gz, object_key, project_id, project_path, ord::int AS ord, before + bytes < total AS more
           FROM (SELECT r.*, i.ord, b.bytes, sum(b.bytes) OVER (ORDER BY i.ord) - b.bytes AS before, sum(b.bytes) OVER () AS total
                   FROM unnest($2::text[]) WITH ORDINALITY AS i(id, ord)
                   JOIN raw_sessions r ON r.tenant=$1 AND r.session_id=i.id AND ${HAS_ARCHIVE}
                  CROSS JOIN LATERAL (SELECT 1 + COALESCE(octet_length(r.gz), 0) AS bytes) b) sized
          WHERE before < $3 ORDER BY ord`,
        [this.t, sessionIds.slice(from), RAW_BATCH_BYTES]);
      for (const r of rows) {
        const objects = r.object_key ? getObjectStore() : null;
        if (r.object_key && !objects) throw new Error(`session ${r.session_id} is archived in object storage, which this server has no configuration for`);
        const gz: Buffer = objects ? await objects.get(r.object_key) : r.gz;
        yield { session_id: r.session_id, tool: r.tool, mtime: Number(r.mtime), size: Number(r.size), gz, project_id: r.project_id ?? '', project_path: r.project_path ?? '' };
      }
      const last = rows.at(-1);
      if (!last?.more) return;
      from += last.ord;
    }
  }
  /**
   * The archives that a repair pass must open. One query compares the numbers
   * that the last check stored with the numbers of the view. An archive is in
   * the list when it changed since its check, when `version` changed, or when its
   * view lost something: fewer messages, no metadata row, no search chunk, or a
   * diff or prompt row written after the check. A view with an uncounted row is
   * not compared by its messages.
   */
  async rawSessionsToCheck(version: string): Promise<Array<{ session_id: string; mtime: number; size: number }>> {
    // The primary, because the pass before this one stored the numbers there.
    const rows = await this.qrWide(
      `WITH tails AS (
         SELECT left(id, -11) AS sid, sum(msg_count) AS n, bool_or(msg_count < 0) AS uncounted
           FROM content_cache WHERE tenant=$1 AND source_type='session_tail' GROUP BY 1
       )
       SELECT r.session_id, r.mtime, r.size
         FROM raw_sessions r
         LEFT JOIN content_cache c ON c.tenant=r.tenant AND c.id=r.session_id AND c.source_type='session'
         LEFT JOIN tails t ON t.sid=r.session_id
        WHERE r.tenant=$1 AND (r.object_key <> '' OR r.gz IS NOT NULL) AND (
              r.check_version <> $2
           OR EXISTS (SELECT 1 FROM compute_cache d WHERE d.tenant=r.tenant AND d.session_id=r.session_id
                         AND d.kind IN ('diff','markers') AND d.computed_at > r.checked_at)
           OR (r.msg_count > 0 AND (
                 c.id IS NULL
              OR (c.msg_count >= 0 AND NOT COALESCE(t.uncounted, false) AND c.msg_count + COALESCE(t.n, 0) < r.msg_count)
              OR NOT EXISTS (SELECT 1 FROM memory_metadata m WHERE m.tenant=r.tenant AND m.id=r.session_id AND m.source_type='session')
              OR (r.has_text AND NOT EXISTS (SELECT 1 FROM memory_chunks k
                                              WHERE k.tenant=r.tenant AND k.source_type='session' AND k.item_id=r.session_id)))))`,
      [this.t, version], { session_id: 'text', mtime: 'number', size: 'number' }, { primary: true });
    return rows.map((r: any) => ({ session_id: r.session_id, mtime: Number(r.mtime), size: Number(r.size) }));
  }

  /** Store what a check found in the archive of `read`. A capture that arrived since then stays unchecked. */
  async markRawSessionChecked(sessionId: string, read: { size: number; mtime: number }, found: { version: string; messages: number; hasText: boolean; checkedAt: number }): Promise<void> {
    await runUnrestricted(() => this.q(
      `UPDATE raw_sessions SET msg_count=$5, has_text=$6, check_version=$7, checked_at=$8
        WHERE tenant=$1 AND session_id=$2 AND size=$3 AND mtime=$4`,
      [this.t, sessionId, read.size, intMs(read.mtime), found.messages, found.hasText, found.version, found.checkedAt]));
  }

  /**
   * The sessions that a secret scan must read, with the mark to store after the
   * scan. The mark is the newest mtime and the bytes of the stored text, so it
   * changes when a sync, an append, a repair or a compaction writes that text.
   */
  async sessionsToScan(version: string): Promise<Array<{ session_id: string; mtime: number; size: number; mark: string }>> {
    const bytes = `CASE WHEN object_key <> '' THEN content_bytes ELSE octet_length(content_json) END`;
    const rows = await this.qrWide(
      `WITH view AS (
         SELECT CASE source_type WHEN 'session' THEN id ELSE left(id, -11) END AS sid, max(mtime) || ':' || sum(${bytes}) AS mark
           FROM content_cache WHERE tenant=$1 AND source_type IN ('session','session_tail') GROUP BY 1
       )
       SELECT r.session_id, r.mtime, r.size, v.mark
         FROM raw_sessions r JOIN view v ON v.sid=r.session_id
        WHERE r.tenant=$1 AND (r.scan_version <> $2 OR r.scan_mark <> v.mark)`,
      [this.t, version], { session_id: 'text', mtime: 'number', size: 'number', mark: 'text' }, { primary: true });
    return rows.map((r: any) => ({ session_id: r.session_id, mtime: Number(r.mtime), size: Number(r.size), mark: r.mark }));
  }

  /** Store the marks of the sessions that a scan read. */
  async markSessionsScanned(version: string, rows: Array<{ session_id: string; mark: string }>): Promise<void> {
    if (rows.length === 0) return;
    await runUnrestricted(() => this.q(
      `UPDATE raw_sessions r SET scan_version=$2, scan_mark=u.mark
         FROM unnest($3::text[], $4::text[]) AS u(id, mark) WHERE r.tenant=$1 AND r.session_id=u.id`,
      [this.t, version, rows.map((r) => r.session_id), rows.map((r) => r.mark)]));
  }

  async listRawSessionVersions(): Promise<Array<{ session_id: string; mtime: number; size: number }>> {
    const rows = await this.qrWide(`SELECT session_id, mtime, size FROM raw_sessions WHERE tenant=$1 AND ${HAS_ARCHIVE}`, [this.t],
      { session_id: 'text', mtime: 'number', size: 'number' });
    return rows.map((r: any) => ({ session_id: r.session_id, mtime: Number(r.mtime), size: Number(r.size) }));
  }
  /**
   * Item counts grouped by (source_type, tool), counted by the database.
   *
   * The memory-status panel built this with thirteen queries — one per source
   * type, each fetching up to 50,000 whole rows — and parsed every row's
   * extra_json in JavaScript to read one field. Measured at 3,125 ms average
   * and 21 seconds at worst on a tenant with 15,395 items.
   *
   * `IS JSON OBJECT` stands in for the try/catch the loop had: a row whose
   * extra_json is malformed counts under the historical default instead of
   * failing the whole query.
   */
  async sourceToolCounts(): Promise<Record<string, Record<string, number>>> {
    const rows = await this.qr(
      `SELECT source_type,
              COALESCE(NULLIF(CASE WHEN extra_json IS JSON OBJECT
                                   THEN extra_json::jsonb->>'tool' END, ''), 'claude') AS tool,
              count(*)::int AS n
         FROM memory_metadata
        WHERE tenant=$1
        GROUP BY 1, 2`, [this.t]);
    const out: Record<string, Record<string, number>> = {};
    for (const r of rows) {
      (out[r.source_type] ??= {})[r.tool] = Number(r.n);
    }
    return out;
  }
  /**
   * Sessions per project path, counted by the database.
   *
   * The status endpoint built this by fetching every session row — up to
   * 100,000 of them, every column including extra_json — and counting in
   * JavaScript. On one tenant that is 11,024 rows out of a 36 MB table, behind
   * a 30-second cache, on every pod, while the dashboard's event stream asks
   * for it every 2 seconds. It returns one row per distinct project instead:
   * about 298.
   */
  async sessionProjectCounts(): Promise<{ projects: Record<string, number>; total: number }> {
    const rows = await this.qr(
      `SELECT project_path, SUM(items)::int AS n
         FROM item_totals
        WHERE tenant=$1 AND source_type='session'
        GROUP BY project_path HAVING SUM(items) > 0`, [this.t]);
    const projects: Record<string, number> = {};
    let total = 0;
    for (const r of rows) {
      total += Number(r.n);
      if (r.project_path) projects[r.project_path] = (projects[r.project_path] || 0) + Number(r.n);
    }
    return { projects, total };
  }
  /**
   * How many archives this tenant holds.
   *
   * The sync-status panel showed this count by listing every row and taking
   * `.length`. On one tenant that is 11,406 rows per poll, and the panel polls:
   * 19,042 requests over seven days moved roughly 217 million rows to render a
   * number.
   *
   * A session id is unique in its tenant. DISTINCT takes the ids in the order of the
   * primary key, so the planner reads that index. The row policy gives every plan about
   * the same cost, and `count(*)` read the whole table: 791 blocks for 10,000 archives,
   * and 421 from the indexes (issue #121).
   */
  async countRawSessions(): Promise<number> {
    const r = await this.oneRo(`SELECT count(DISTINCT session_id)::int AS n FROM raw_sessions WHERE tenant=$1`, [this.t]);
    return Number(r?.n ?? 0);
  }
  /**
   * Project ids that still have an action nobody has dismissed.
   *
   * The tracked-tasks route asked this project by project, and asked it by
   * fetching up to 100 whole action rows and testing them in JavaScript — one
   * query per project to compute one boolean, 185 round trips on a tenant with
   * 37 projects.
   */
  async openCodeActionRoots(): Promise<string[]> {
    // The path column alone: a project row also holds the code map of the project.
    const rows = await this.qr(
      `SELECT DISTINCT p.root_path FROM code_projects p
        WHERE p.tenant=$1 AND p.root_path <> ''
          AND EXISTS (SELECT 1 FROM code_actions a
                       WHERE a.tenant=p.tenant AND a.project_id=p.project_id AND a.status <> 'dismissed')`, [this.t]);
    return rows.map((r: any) => String(r.root_path)).sort();
  }
  async listEnvelopesMissingRawArchive(sinceMs = 0, limit = 200): Promise<string[]> {
    const rows = await this.qr(
      `SELECT c.id FROM content_cache c
       WHERE c.tenant=$1 AND c.source_type='session' AND c.mtime >= $2
         AND NOT EXISTS (SELECT 1 FROM raw_sessions r WHERE r.tenant=$1 AND r.session_id = c.id AND (r.object_key <> '' OR r.gz IS NOT NULL))
         AND NOT EXISTS (SELECT 1 FROM sync_intents i
                         WHERE i.tenant=$1 AND i.kind='recheck_session' AND i.name = c.id
                           AND i.created_at >= c.mtime)
       ORDER BY c.mtime DESC LIMIT $3`,
      [this.t, Math.floor(sinceMs) || 0, limit]);
    return rows.map((r: any) => r.id);
  }

  // ── KV ──
  async kvSet(scope: string, key: string, value: string): Promise<void> {
    await this.q(`INSERT INTO kv_store (tenant,scope,key,value,updated_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant,scope,key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`, [this.t, scope, key, value, Date.now()]);
  }
  async kvGet(scope: string, key: string): Promise<Ret<'kvGet'>> {
    return (await this.one(`SELECT value, updated_at FROM kv_store WHERE tenant=$1 AND scope=$2 AND key=$3`, [this.t, scope, key])) ?? null;
  }
  async kvDelete(scope: string, key: string): Promise<boolean> {
    const r = await tenantQuery(this.pool, this.tenant, `DELETE FROM kv_store WHERE tenant=$1 AND scope=$2 AND key=$3`, [this.t, scope, key]);
    return r.rowCount > 0;
  }
  async kvList(scope?: string, limit = 200): Promise<Ret<'kvList'>> {
    if (scope === undefined) return this.q(`SELECT scope, key, value, updated_at FROM kv_store WHERE tenant=$1 ORDER BY updated_at DESC LIMIT $2`, [this.t, limit]) as any;
    return this.q(`SELECT scope, key, value, updated_at FROM kv_store WHERE tenant=$1 AND scope=$2 ORDER BY updated_at DESC LIMIT $3`, [this.t, scope, limit]) as any;
  }
  async kvSetMany(scope: string, rows: ReadonlyArray<{ key: string; value: string }>): Promise<void> {
    if (rows.length === 0) return;
    await this.q(
      `INSERT INTO kv_store (tenant,scope,key,value,updated_at)
       SELECT $1, $2, r.key, r.value, $5 FROM unnest($3::text[], $4::text[]) AS r(key, value)
       ON CONFLICT (tenant,scope,key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      [this.t, scope, rows.map((r) => r.key), rows.map((r) => r.value), Date.now()]);
  }
  async kvLockMany(scope: string, keys: readonly string[]): Promise<Map<string, string>> {
    if (keys.length === 0) return new Map();
    // The order of the keys is the order of the locks, so two callers do not wait for each other.
    const rows = await this.q(
      `SELECT key, value FROM kv_store WHERE tenant=$1 AND scope=$2 AND key = ANY($3) ORDER BY key FOR UPDATE`, [this.t, scope, keys]);
    return new Map(rows.map((r: any) => [r.key as string, r.value as string]));
  }
  async kvDeleteMany(scope: string, keys: readonly string[]): Promise<void> {
    if (keys.length > 0) await this.q(`DELETE FROM kv_store WHERE tenant=$1 AND scope=$2 AND key = ANY($3)`, [this.t, scope, keys]);
  }
  async kvKeysBefore(scope: string, before: number, limit: number): Promise<string[]> {
    const rows = await this.q(`SELECT key FROM kv_store WHERE tenant=$1 AND scope=$2 AND updated_at < $3 ORDER BY updated_at LIMIT $4`, [this.t, scope, before, limit]);
    return rows.map((r: any) => r.key as string);
  }

  // ── Cross-tool sync intents (Model B queue) ──
  async enqueueSyncIntent(input: Args<'enqueueSyncIntent'>[0]): Promise<string> {
    const id = 'si_' + randomBytes(8).toString('hex');
    const now = Date.now();
    await this.q(`INSERT INTO sync_intents
      (tenant, id, device_id, kind, artifact_type, name, from_tool, to_tool, status, result, created_at, updated_at, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',NULL,$9,$10,$11)`,
      [this.t, id, input.deviceId ?? null, input.kind, input.artifactType ?? null, input.name ?? null,
       input.fromTool ?? null, input.toTool ?? null, now, now, input.createdBy ?? null]);
    return id;
  }
  async listPendingSyncIntents(deviceId?: string | null, limit = 50): Promise<Ret<'listPendingSyncIntents'>> {
    const rows = await this.q(`SELECT id, device_id, kind, artifact_type, name, from_tool, to_tool, status, result, created_at, updated_at, created_by
      FROM sync_intents WHERE tenant=$1 AND status='pending' AND (device_id IS NULL OR device_id=$2)
      ORDER BY created_at ASC LIMIT $3`, [this.t, deviceId ?? null, limit]);
    return rows.map(normalizeIntentRow) as Ret<'listPendingSyncIntents'>;
  }
  async listAllPendingSyncIntents(limit = 1000): Promise<Ret<'listAllPendingSyncIntents'>> {
    const rows = await this.q(`SELECT id, device_id, kind, artifact_type, name, from_tool, to_tool, status, result, created_at, updated_at, created_by
      FROM sync_intents WHERE tenant=$1 AND status='pending'
      ORDER BY created_at ASC LIMIT $2`, [this.t, limit]);
    return rows.map(normalizeIntentRow) as any;
  }
  async expireStaleSyncIntents(olderThanMs: number): Promise<number> {
    const r = await tenantQuery(this.pool, this.tenant,
      `UPDATE sync_intents SET status='expired', updated_at=$3 WHERE tenant=$1 AND status='pending' AND created_at < $2`,
      [this.t, Math.floor(olderThanMs), Date.now()]);
    return r.rowCount ?? 0;
  }
  async ackSyncIntent(id: string, status: 'done' | 'error', result?: string | null): Promise<boolean> {
    const r = await tenantQuery(this.pool, this.tenant,
      `UPDATE sync_intents SET status=$2, result=$3, updated_at=$4 WHERE tenant=$1 AND id=$5`,
      [this.t, status, result ?? null, Date.now(), id]);
    return r.rowCount > 0;
  }
  async listSyncIntents(limit = 50): Promise<Ret<'listSyncIntents'>> {
    const rows = await this.qr(`SELECT id, device_id, kind, artifact_type, name, from_tool, to_tool, status, result, created_at, updated_at, created_by
      FROM sync_intents WHERE tenant=$1 ORDER BY created_at DESC LIMIT $2`, [this.t, limit]);
    return rows.map(normalizeIntentRow) as Ret<'listSyncIntents'>;
  }

  // ── code intelligence (codeindex merge) ──
  async upsertCodeProject(p: Args<'upsertCodeProject'>[0]): Promise<void> {
    const now = Date.now();
    // code_* is PROJECT-scoped SHARED data (one row per project, any member may
    // re-index it). Run the upsert UNRESTRICTED so the ON CONFLICT conflict-check
    // isn't fail-closed by the author_visibility SELECT gate when the indexing
    // member has no visible session in the project. Safe: no author-write-guard on
    // code_*, tenant isolation still applies, reads stay gated. See runUnrestricted.
    // label omitted from the UPDATE set so a user-assigned label survives re-index.
    await runUnrestricted(() => this.q(`INSERT INTO code_projects
      (tenant, project_id, root_path, file_count, symbol_count, langs_json, health_json, map_json, label, indexed_by, last_indexed_at, collector_version, created_at, updated_at, evidence)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13,$14::jsonb)
      ON CONFLICT (tenant, project_id) DO UPDATE SET
        root_path=excluded.root_path, file_count=excluded.file_count, symbol_count=excluded.symbol_count,
        langs_json=excluded.langs_json, health_json=excluded.health_json, map_json=excluded.map_json,
        indexed_by=excluded.indexed_by, last_indexed_at=excluded.last_indexed_at,
        collector_version=excluded.collector_version, updated_at=excluded.updated_at,
        evidence=code_projects.evidence || jsonb_build_object('cycles', excluded.evidence->'cycles')`,
      [this.t, p.projectId, p.rootPath, p.fileCount | 0, p.symbolCount | 0,
       JSON.stringify(p.langs ?? {}), JSON.stringify(p.health ?? {}), JSON.stringify(p.map ?? {}),
       p.label ?? null, p.indexedBy ?? null, intMs(p.lastIndexedAt), p.collectorVersion ?? null, now,
       evidenceJson(storedEvidence(p.map?.buckets?.cycles, [], []))]));
  }
  async getCodeProject(projectId: string): Promise<Ret<'getCodeProject'>> {
    const r = await this.oneRo(`SELECT * FROM code_projects WHERE tenant=$1 AND project_id=$2`, [this.t, projectId]);
    return (r ? pgRowToCodeProject(r) : null) as Ret<'getCodeProject'>;
  }
  async listCodeProjects(): Promise<Ret<'listCodeProjects'>> {
    // No map_json: on 2026-12-28 the maps of all projects of a tenant took a server
    // from 76 to 254 MB of heap in 3 s, and it ended at its heap limit.
    return (await this.codeProjectListRows()).map(pgRowToCodeProjectListed) as Ret<'listCodeProjects'>;
  }
  /** `evidence` adds the stored evidence, and leaves out a project that has none. */
  private codeProjectListRows(opts: { evidence?: boolean } = {}): Promise<any[]> {
    return this.qr(
      `SELECT project_id, root_path, file_count, symbol_count, langs_json, health_json, label,
              indexed_by, last_indexed_at, collector_version, created_at, updated_at
              ${opts.evidence ? ', evidence' : ''}
         FROM code_projects WHERE tenant=$1 ${opts.evidence ? 'AND evidence IS NOT NULL' : ''} ORDER BY last_indexed_at DESC`, [this.t]);
  }
  async setCodeProjectLabel(projectId: string, label: Args<'setCodeProjectLabel'>[1]): Promise<boolean> {
    const r = await tenantQuery(this.pool, this.tenant,
      `UPDATE code_projects SET label=$2, updated_at=$3 WHERE tenant=$1 AND project_id=$4`,
      [this.t, label, Date.now(), projectId]);
    return r.rowCount > 0;
  }
  async deleteCodeProject(projectId: string): Promise<boolean> {
    return this.tx(async (c) => {
      await c.query(`DELETE FROM code_findings WHERE tenant=$1 AND project_id=$2`, [this.t, projectId]);
      await c.query(`DELETE FROM code_hotspots WHERE tenant=$1 AND project_id=$2`, [this.t, projectId]);
      await c.query(`DELETE FROM code_actions WHERE tenant=$1 AND project_id=$2`, [this.t, projectId]);
      const r = await c.query(`DELETE FROM code_projects WHERE tenant=$1 AND project_id=$2`, [this.t, projectId]);
      return r.rowCount > 0;
    });
  }

  async replaceCodeFindings(projectId: string, findings: Args<'replaceCodeFindings'>[1]): Promise<number> {
    const now = Date.now();
    // Unrestricted: PROJECT-scoped shared data — see upsertCodeProject.
    return runUnrestricted(() => this.tx(async (c) => {
      // The previous rows' CONTENT, not only their ids. A finding's id is a hash
      // of its content, so when the hashing changes the same finding arrives
      // wearing a new id — and a carry-forward keyed on the stored id silently
      // discards every triage verdict and resets every age to now. Recomputing
      // the old rows' ids with TODAY's function is what makes the two comparable.
      const prev = (await c.query(
        `SELECT ${FINDING_COLUMNS.join(',')} FROM code_findings WHERE tenant=$1 AND project_id=$2`, [this.t, projectId])).rows;
      const prevIds = codeFindingIds(projectId, prev.map((r: any) => ({
        category: r.category, file: r.file, line: r.line, rule: r.rule, title: r.title, snippet: r.snippet,
      })));
      // Keyed by the RECOMPUTED id. Two old rows can collapse onto one when they
      // were duplicates of each other: keep the earliest first_seen_at, and keep
      // a triaged status over 'open' — a human's verdict must not be lost to a
      // collapse it had no say in.
      const carriedById = new Map<string, { first_seen_at: number; status: string }>();
      const remap = new Map<string, string>();
      prev.forEach((r: any, i: number) => {
        const id = prevIds[i];
        if (id !== r.id) remap.set(r.id, id);
        const seen = Number(r.first_seen_at);
        const held = carriedById.get(id);
        carriedById.set(id, {
          first_seen_at: held ? Math.min(held.first_seen_at, seen) : seen,
          status: held && held.status !== 'open' ? held.status : String(r.status),
        });
      });

      // Ids for the WHOLE batch: a finding's identity includes its ordinal among
      // identical siblings in the same file, which no per-row call can know.
      const batchIds = codeFindingIds(projectId, findings);
      const rows = findings.map((f, i) => {
        const id = f.id ?? batchIds[i];
        const carried = carriedById.get(id);
        return [this.t, id, projectId, f.category, f.severity, f.file, f.line ?? null, f.rule, f.title,
          f.snippet ?? '', f.why ?? '', f.agentPrompt ?? '', carried?.status ?? 'open',
          carried ? Number(carried.first_seen_at) : now, now, JSON.stringify(f.extra ?? {})];
      });
      const stored = dedupeById(rows);
      await replaceRows(c, 'code_findings', FINDING_COLUMNS, 'last_seen_at', prev, stored);
      const kept = new Map(rows.map((row, i) => [row[1] as string, findings[i]]));
      await this.changeCodeEvidence(c, projectId, findingsEvidence([...kept.values()]));

      // Move the CARDS with the ids, in this transaction.
      //
      // A card names a finding by id. Nothing else in the schema does, so this is
      // the referential-integrity half of the rename and it belongs where both
      // sides are known — the alternative is a window in which a card points at a
      // row that no longer exists, and auto-tasks reads that as "the finding is
      // gone, the work must be done" and closes it. That is not hypothetical:
      // it closed 93 of 97 cards on one board while every finding was still open.
      if (remap.size) {
        const from = [...remap.keys()];
        const to = from.map((k) => remap.get(k) as string);
        await c.query(
          `UPDATE team_tasks AS t SET linked_finding_id = m.new_id,
             linked_finding_identity = CASE WHEN t.linked_finding_identity = m.old_id
                                            THEN m.new_id ELSE t.linked_finding_identity END
             FROM (SELECT unnest($2::text[]) AS old_id, unnest($3::text[]) AS new_id) AS m
            WHERE t.tenant = $1 AND t.linked_finding_id = m.old_id`,
          [this.t, from, to],
        );
      }
      // The count of what is STORED, not of what was offered: the two differ by
      // exactly the duplicates the collector emitted, and reporting the input
      // would tell an operator the board is bigger than it is.
      return stored.length;
    }));
  }
  async codeFindingsByIds(ids: string[]): Promise<Ret<'listCodeFindings'>> {
    if (!ids.length) return [] as Ret<'listCodeFindings'>;
    const rows = await this.qrWide(
      `SELECT * FROM code_findings WHERE tenant=$1 AND id = ANY($2)`, [this.t, ids], CODE_FINDING_COLUMNS);
    return rows.map(pgRowToCodeFinding) as Ret<'listCodeFindings'>;
  }
  async listCodeFindings(projectId?: string, opts: Args<'listCodeFindings'>[1] = {}): Promise<Ret<'listCodeFindings'>> {
    const where: string[] = ['tenant=$1']; const params: unknown[] = [this.t];
    if (projectId) { params.push(projectId); where.push(`project_id=$${params.length}`); }
    if (opts.severity) { params.push(opts.severity); where.push(`severity=$${params.length}`); }
    if (opts.category) { params.push(opts.category); where.push(`category=$${params.length}`); }
    // With one severity, idx_code_findings_recent gives the rows in order and the read stops at the limit.
    const bySeverity = opts.severity ? '' : `CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END,`;
    params.push(opts.limit ?? 500);
    const rows = await this.qrWide(`SELECT * FROM code_findings WHERE ${where.join(' AND ')}
      ORDER BY ${bySeverity} last_seen_at DESC
      LIMIT $${params.length}`, params, CODE_FINDING_COLUMNS);
    return rows.map(pgRowToCodeFinding) as Ret<'listCodeFindings'>;
  }
  async codeFindingsSummary(projectId?: string): Promise<Ret<'codeFindingsSummary'>> {
    const params: unknown[] = [this.t];
    let where = 'tenant=$1';
    if (projectId) { params.push(projectId); where += ` AND project_id=$2`; }
    const rows = await this.qr(`SELECT severity, category, COUNT(*)::int AS c FROM code_findings WHERE ${where} GROUP BY severity, category`, params);
    return PgStore.findingsSummary(rows);
  }

  private static findingsSummary(rows: Array<{ severity: string; category: string; c: number }>): Ret<'codeFindingsSummary'> {
    const sum: any = { total: 0, bySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 }, byCategory: {} };
    for (const r of rows) {
      sum.total += r.c;
      if (r.severity in sum.bySeverity) sum.bySeverity[r.severity] += r.c;
      sum.byCategory[r.category] = (sum.byCategory[r.category] ?? 0) + r.c;
    }
    return sum;
  }

  async codeProjectSignals(): Promise<CodeProjectSignals[]> {
    const projects = await this.codeProjectListRows({ evidence: true });
    // The ids come from the read before it, so the row policy of code_projects runs one time.
    const sessions = await this.qr(
      `SELECT project_id, id FROM (SELECT project_id, id, row_number() OVER (PARTITION BY project_id ORDER BY mtime DESC) AS place
         FROM memory_metadata WHERE tenant=$1 AND source_type='session' AND project_id <> '' AND project_id = ANY($2)) ranked
        WHERE place <= 200 ORDER BY project_id, place`, [this.t, projects.map((r) => r.project_id)]);
    const ids = new Map<string, string[]>();
    for (const r of sessions) { const own = ids.get(r.project_id); if (own) own.push(r.id); else ids.set(r.project_id, [r.id]); }
    return projects.map((r) => {
      const { cycles, ...evidence } = r.evidence as StoredEvidence;
      return {
        project: { ...pgRowToCodeProjectListed(r), map: { buckets: { cycles } } },
        ...evidence,
        sessionIds: ids.get(r.project_id) ?? [],
      };
    });
  }

  /**
   * Put the part that a write changed into the stored evidence, in the transaction of the write. The statement
   * locks the row of the project also when it has no evidence yet, so `fillCodeEvidence` waits for the write.
   */
  private async changeCodeEvidence(c: any, projectId: string, part: Partial<StoredEvidence>): Promise<void> {
    await c.query(`UPDATE code_projects SET evidence = evidence || $3::jsonb WHERE tenant=$1 AND project_id=$2`,
      [this.t, projectId, evidenceJson(part)]);
  }
  async codeProjectsWithoutEvidence(): Promise<string[]> {
    const rows = await runUnrestricted(() => this.q(
      `SELECT project_id FROM code_projects WHERE tenant=$1 AND evidence IS NULL ORDER BY last_indexed_at DESC`, [this.t]));
    return rows.map((r) => r.project_id);
  }
  async fillCodeEvidence(projectId: string): Promise<boolean> {
    return runUnrestricted(() => this.tx(async (c) => {
      // The lock comes first, so the reads after it see each write that ended, and a later write waits for this one.
      const own = (await c.query(
        `SELECT map_json FROM code_projects WHERE tenant=$1 AND project_id=$2 AND evidence IS NULL FOR UPDATE`, [this.t, projectId])).rows[0];
      if (!own) return false;
      const findings = (await c.query(
        `SELECT category, severity, rule, file, line, title FROM code_findings WHERE tenant=$1 AND project_id=$2 ORDER BY last_seen_at DESC`,
        [this.t, projectId])).rows;
      const hotspots = (await c.query(
        `SELECT file, churn, complexity, score FROM code_hotspots WHERE tenant=$1 AND project_id=$2`, [this.t, projectId])).rows;
      const cycles = pgJson<Partial<CodeMap>>(own.map_json, {}).buckets?.cycles;
      await c.query(`UPDATE code_projects SET evidence = $3::jsonb WHERE tenant=$1 AND project_id=$2`,
        [this.t, projectId, evidenceJson(storedEvidence(cycles, findings, hotspots))]);
      return true;
    }));
  }

  async replaceCodeHotspots(projectId: string, hotspots: Args<'replaceCodeHotspots'>[1]): Promise<number> {
    const now = Date.now();
    // Unrestricted: PROJECT-scoped shared data — see upsertCodeProject.
    return runUnrestricted(() => this.tx(async (c) => {
      const prev = (await c.query(
        `SELECT ${HOTSPOT_COLUMNS.join(',')} FROM code_hotspots WHERE tenant=$1 AND project_id=$2`, [this.t, projectId])).rows;
      // `score` is a REAL, so the row holds the nearest 32-bit number.
      const rows = hotspots.map((h) => [this.t, codeHotspotId(projectId, h.file), projectId, h.file,
        h.churn | 0, h.complexity | 0, Math.fround(h.score), h.aiAuthored ? 1 : 0, h.lines | 0, h.suggestion ?? '', now]);
      await replaceRows(c, 'code_hotspots', HOTSPOT_COLUMNS, 'last_seen_at', prev.map((p: any) => ({ ...p, score: Math.fround(p.score) })), dedupeById(rows));
      await this.changeCodeEvidence(c, projectId, hotspotsEvidence([...new Map(hotspots.map((h) => [h.file, h])).values()]));
      return hotspots.length;
    }));
  }
  async listCodeHotspots(projectId?: string, limit = 100): Promise<Ret<'listCodeHotspots'>> {
    const params: unknown[] = [this.t];
    let where = 'tenant=$1';
    if (projectId) { params.push(projectId); where += ` AND project_id=$2`; }
    params.push(limit);
    const rows = await this.qr(`SELECT * FROM code_hotspots WHERE ${where} ORDER BY score DESC LIMIT $${params.length}`, params);
    return rows.map(pgRowToCodeHotspot) as Ret<'listCodeHotspots'>;
  }

  async upsertCodeActions(projectId: string, actions: Args<'upsertCodeActions'>[1]): Promise<number> {
    const now = Date.now();
    // Unrestricted: PROJECT-scoped shared data — see upsertCodeProject.
    return runUnrestricted(() => this.tx(async (c) => {
      const rows = actions.map((a) => {
        const id = a.id ?? codeActionId(projectId, a);
        return [this.t, id, projectId, a.pri | 0, a.category, a.title, a.fix,
          JSON.stringify(a.loc ?? []), a.agentPrompt, 'suggested', 0, now, now,
          JSON.stringify(a.covers ?? [])];
      });
      const prev = (await c.query(
        `SELECT ${ACTION_COLUMNS.join(',')} FROM code_actions WHERE tenant=$1 AND project_id=$2`, [this.t, projectId])).rows;
      // Preserve status/queued/created_at on conflict (durable user state).
      await bulkInsert(c, 'code_actions', ACTION_COLUMNS,
        rowsToWrite(ACTION_COLUMNS, 'updated_at', prev, dedupeById(rows), ['status', 'queued', 'created_at']),
        `ON CONFLICT (tenant, id) DO UPDATE SET
           pri=excluded.pri, category=excluded.category, title=excluded.title, fix=excluded.fix,
           loc_json=excluded.loc_json, agent_prompt=excluded.agent_prompt, updated_at=excluded.updated_at,
           covers_json=excluded.covers_json`);
      // Prune stale suggestions this run no longer produced (e.g. old false
      // positives dropped by an improved collector), but keep anything the user
      // triaged (queued/done/dismissed) so their state is never lost.
      await c.query(
        `DELETE FROM code_actions WHERE tenant=$1 AND project_id=$2 AND status='suggested' AND id <> ALL($3::text[])`,
        [this.t, projectId, rows.map((r) => r[1] as string)]);
      return actions.length;
    }));
  }
  async listCodeActions(projectId?: string, opts: Args<'listCodeActions'>[1] = {}): Promise<Ret<'listCodeActions'>> {
    const where: string[] = ['tenant=$1']; const params: unknown[] = [this.t];
    if (projectId) { params.push(projectId); where.push(`project_id=$${params.length}`); }
    if (opts.status) { params.push(opts.status); where.push(`status=$${params.length}`); }
    if (opts.queued !== undefined) { params.push(opts.queued ? 1 : 0); where.push(`queued=$${params.length}`); }
    params.push(opts.limit ?? 200);
    const rows = await this.qr(`SELECT * FROM code_actions WHERE ${where.join(' AND ')} ORDER BY pri ASC, updated_at DESC LIMIT $${params.length}`, params);
    return rows.map(pgRowToCodeAction) as Ret<'listCodeActions'>;
  }
  async setCodeActionStatus(id: string, status: Args<'setCodeActionStatus'>[1], queued?: boolean): Promise<boolean> {
    if (queued === undefined) {
      const r = await tenantQuery(this.pool, this.tenant,
        `UPDATE code_actions SET status=$2, updated_at=$3 WHERE tenant=$1 AND id=$4`, [this.t, status, Date.now(), id]);
      return r.rowCount > 0;
    }
    const r = await tenantQuery(this.pool, this.tenant,
      `UPDATE code_actions SET status=$2, queued=$3, updated_at=$4 WHERE tenant=$1 AND id=$5`,
      [this.t, status, queued ? 1 : 0, Date.now(), id]);
    return r.rowCount > 0;
  }
  async setCodeActionStatuses(items: ReadonlyArray<{ id: string; status: string; queued: boolean }>): Promise<Set<string>> {
    if (items.length === 0) return new Set();
    // An UPDATE takes one source row for each target row, so the last item of an id counts.
    const byId = [...new Map(items.map((i) => [i.id, i])).values()];
    const r = await tenantQuery(this.pool, this.tenant,
      `UPDATE code_actions a SET status=i.status, queued=i.queued, updated_at=$5
         FROM unnest($2::text[], $3::text[], $4::int[]) AS i(id, status, queued)
        WHERE a.tenant=$1 AND a.id=i.id RETURNING a.id`,
      [this.t, byId.map((i) => i.id), byId.map((i) => i.status), byId.map((i) => (i.queued ? 1 : 0)), Date.now()]);
    return new Set(r.rows.map((row: any) => row.id));
  }

  async close(): Promise<void> { /* pooled connection is shared (pg-pool.ts) — closePgPools() ends it */ }
}

/** pg returns BIGINT as string — coerce the epoch columns back to numbers. */
function normalizeIntentRow(r: any): any {
  return { ...r, created_at: Number(r.created_at), updated_at: Number(r.updated_at) };
}

/** De-dupe bulk-insert rows by the id column (index 1), keeping the last —
 *  required before an ON CONFLICT INSERT, and a guard against two findings
 *  hashing to the same deterministic id within one run. */
function dedupeById(rows: unknown[][]): unknown[][] {
  return [...new Map(rows.map((r) => [r[1], r])).values()];
}

const FINDING_COLUMNS = ['tenant','id','project_id','category','severity','file','line','rule','title','snippet','why','agent_prompt','status','first_seen_at','last_seen_at','extra_json'];
const HOTSPOT_COLUMNS = ['tenant','id','project_id','file','churn','complexity','score','ai_authored','lines','suggestion','last_seen_at'];
const ACTION_COLUMNS = ['tenant','id','project_id','pri','category','title','fix','loc_json','agent_prompt','status','queued','created_at','updated_at','covers_json'];

/** An unchanged row gets a new time one time a day, so the lists that sort by the time keep the projects in use at the top. */
const SEEN_AGAIN_MS = 24 * 60 * 60 * 1000;

/**
 * The rows of an index that the table does not hold yet, or holds with other values (#107). Each index sends every row
 * of the project, and most rows are the same as before. `time` is the column with the time of the index, and `kept`
 * names the columns that a conflict leaves as they are. The id is the second column.
 */
function rowsToWrite(columns: string[], time: string, prev: any[], rows: unknown[][], kept: string[] = []): unknown[][] {
  const held = new Map(prev.map((p) => [p.id, p]));
  const at = columns.indexOf(time);
  const compared = columns.map((_, i) => i).filter((i) => i !== at && !kept.includes(columns[i]));
  // A BIGINT comes as text, so both sides compare as text.
  const text = (v: unknown) => (v == null ? null : String(v));
  return rows.filter((row) => {
    const old = held.get(row[1]);
    return !old || Number(row[at]) - Number(old[time]) >= SEEN_AGAIN_MS || compared.some((i) => text(row[i]) !== text(old[columns[i]]));
  });
}

/** Make the rows of a project the rows of an index: delete what is gone, and write what is new or changed. */
async function replaceRows(c: any, table: string, columns: string[], time: string, prev: any[], rows: unknown[][]): Promise<void> {
  const write = rowsToWrite(columns, time, prev, rows);
  const now = new Set(rows.map((row) => row[1]));
  const gone = [...prev.map((p) => p.id).filter((id) => !now.has(id)), ...write.map((row) => row[1])];
  if (prev.length && gone.length) await c.query(`DELETE FROM ${table} WHERE tenant=$1 AND id = ANY($2::text[])`, [rows[0]?.[0] ?? prev[0].tenant, gone]);
  await bulkInsert(c, table, columns, write);
}

// ── code-intel pg row mappers (TEXT json columns parsed, BIGINT epochs → number) ──
function pgJson<T>(s: any, fallback: T): T {
  if (s == null) return fallback;
  if (typeof s === 'object') return s as T;          // jsonb would arrive parsed
  try { return JSON.parse(s) as T; } catch { return fallback; }
}
/** Evidence as text for a JSONB value, which refuses a half of a surrogate pair and the character NUL. A cut title can end in a half. */
function evidenceJson(part: Partial<StoredEvidence>): string {
  return JSON.stringify(part, (_key, v) => (typeof v === 'string' ? Buffer.from(v).toString().replaceAll('\0', '') : v));
}
function pgRowToCodeProject(r: any): any {
  return { ...pgRowToCodeProjectListed(r), map: pgJson(r.map_json, {}) };
}
function pgRowToCodeProjectListed(r: any): any {
  return {
    projectId: r.project_id, rootPath: r.root_path, fileCount: r.file_count, symbolCount: r.symbol_count,
    langs: pgJson(r.langs_json, {}), health: pgJson(r.health_json, {}),
    label: r.label ?? null, indexedBy: r.indexed_by ?? null, lastIndexedAt: Number(r.last_indexed_at),
    collectorVersion: r.collector_version == null ? null : Number(r.collector_version),
    createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
  };
}
function pgRowToCodeFinding(r: any): any {
  return {
    id: r.id, projectId: r.project_id, category: r.category, severity: r.severity, file: r.file,
    line: r.line ?? null, rule: r.rule, title: r.title, snippet: r.snippet, why: r.why,
    agentPrompt: r.agent_prompt, status: r.status, firstSeenAt: Number(r.first_seen_at),
    lastSeenAt: Number(r.last_seen_at), extra: pgJson(r.extra_json, {}),
  };
}
function pgRowToCodeHotspot(r: any): any {
  return {
    id: r.id, projectId: r.project_id, file: r.file, churn: r.churn, complexity: r.complexity,
    score: Number(r.score), aiAuthored: !!r.ai_authored, lines: r.lines, suggestion: r.suggestion ?? '', lastSeenAt: Number(r.last_seen_at),
  };
}
function pgRowToCodeAction(r: any): any {
  return {
    id: r.id, projectId: r.project_id, pri: r.pri, category: r.category, title: r.title, fix: r.fix,
    loc: pgJson(r.loc_json, []), agentPrompt: r.agent_prompt, status: r.status,
    queued: !!r.queued, createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
    covers: pgJson(r.covers_json, []),
  };
}

/**
 * Build an OR-ed, prefix-matched tsquery from free text. `websearch_to_tsquery`
 * ANDs every word, so a natural-language query like "Solana node covalidator
 * enclave demo" requires ALL five in one chunk and returns nothing. OR-ing the
 * terms (and prefix-matching with `:*`) returns chunks matching ANY term, and
 * `ts_rank` orders them so chunks hitting more terms float to the top — which
 * is what makes multi-word recall actually find things. Returns null when the
 * query has no usable terms (caller returns []).
 */
export function orPrefixTsQuery(query: string): string | null {
  const words = query.toLowerCase().match(/[a-z0-9_]{2,}/g) || [];
  if (words.length === 0) return null;
  // Dedupe and cap so a pathological query can't build a huge tsquery.
  // (Synonyms are intentionally NOT hardcoded here — see query-expander.ts /
  // the semantic tier for domain-aware expansion; a static word list is both
  // incomplete and wrong for a technical/project-specific corpus.)
  return [...new Set(words)].slice(0, 24).map((w) => `${w}:*`).join(' | ');
}

/**
 * AND variant — require ALL terms. Used as the precision-first attempt for
 * short (2–4 term) queries: OR-of-prefixes over-matches (any single common
 * word qualifies a chunk), so we try AND first and fall back to OR only when
 * AND is too strict to return enough hits. Returns null (→ use OR) outside the
 * 2–4 term window, where AND is either pointless (1 term) or too strict (5+).
 */
export function andPrefixTsQuery(query: string): string | null {
  const words = [...new Set((query.toLowerCase().match(/[a-z0-9_]{2,}/g) || []))];
  if (words.length < 2 || words.length > 4) return null;
  return words.map((w) => `${w}:*`).join(' & ');
}

/** Group chunk rows by item — same shape/logic as MemoryStore.searchFTS. */
function groupChunks(rows: any[], topK: number): MemorySearchResult[] {
  if (rows.length === 0) return [];
  const itemMap = new Map<string, { itemId: string; sourceType: SourceType; title: string; projectPath: string; filePath: string; mtime: number; chunks: Array<{ chunkType: string; text: string; score: number }>; bestScore: number }>();
  for (const row of rows) {
    const score = Number(row.rank) || 0;
    const key = `${row.source_type}:${row.item_id}`;
    if (!itemMap.has(key)) itemMap.set(key, { itemId: row.item_id, sourceType: row.source_type, title: row.title, projectPath: row.project_path, filePath: row.file_path, mtime: row.mtime, chunks: [], bestScore: score });
    const item = itemMap.get(key)!;
    item.chunks.push({ chunkType: row.chunk_type, text: row.text, score });
    if (score > item.bestScore) item.bestScore = score;
  }
  const results: MemorySearchResult[] = [];
  for (const [, item] of itemMap) {
    item.chunks.sort((a, b) => b.score - a.score);
    results.push({ itemId: item.itemId, sourceType: item.sourceType, title: item.title, text: item.chunks[0]?.text || '', score: item.bestScore, chunkType: item.chunks[0]?.chunkType || 'unknown', projectPath: item.projectPath, filePath: item.filePath, mtime: item.mtime, matchedChunks: item.chunks.slice(0, 3) });
  }
  // Preserve the SQL order. Rows arrive sorted by (relevance band DESC, mtime
  // DESC), so each item's first-seen row is its best-band chunk and Map
  // insertion order already reflects the final ranking — re-sorting by raw
  // `score` here would throw away the recency tiebreaker the query applied.
  return results.slice(0, topK);
}
