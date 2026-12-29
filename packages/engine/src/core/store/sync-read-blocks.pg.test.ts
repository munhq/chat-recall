/**
 * The reads that each append of a sync makes read only the rows of its own sessions.
 *
 * In 659 syncs on 2026-12-29 from 12:17 to 13:10 UTC, the p95 of POST /api/sync was
 * 1,250 ms, and the slowest statement of 43 of the 121 syncs above 400 ms was one of
 * the reads in this file (issue #97). `left(id, -11) = …` has no index, so the state
 * of one session read every stored conversation and segment of the account. The number
 * of the last chunk read every chunk of the session with its text.
 *
 * The test takes the statements that the store sends, and reads the blocks of each one
 * from EXPLAIN (ANALYZE, BUFFERS) as the role that the row policies apply to.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { createStore } from './index.js';
import { buildConcurrentIndexes, ensurePgSchema, openPgPool, tenantQuery, tenantTx } from './pg-pool.js';
import { importKgTriples } from './knowledge-graph.js';
import { markerTail, rebuildTailId } from './session-tails.js';
import { runUnrestricted, runWithAuthor } from './tenant-context.js';
import { pgTestUrl } from '../../test-support/pg-urls.js';

const PG_URL = pgTestUrl();
const TENANT = `sync_blocks_${process.pid}`;
const AUTHOR = { sub: 'author-1', device: 'dev-1' };
const SESSIONS = 8_000;
const CHUNKS = 4_000;
const SEGMENTS = 12;
const BASE_MESSAGES = 7;
const ACTIVE = 'ffff0000-active';
const NESTED = `${ACTIVE}#x`;
const MAX_BLOCKS = 40;
const FACTS = 20_000;
const NEW_FACTS = 37;

(PG_URL ? describe : describe.skip)('the blocks that an append reads (postgres)', () => {
  let client: pg.Client;
  let pool: Awaited<ReturnType<typeof openPgPool>>;
  let store: any;
  const asAuthor = <T>(fn: () => Promise<T>) => runWithAuthor(AUTHOR, fn);

  beforeAll(async () => {
    const url = PG_URL!;
    await ensurePgSchema(url);
    pool = await openPgPool(url);
    store = await createStore({ backend: 'postgres', databaseUrl: url, tenant: TENANT } as any);
    client = new pg.Client({ connectionString: url });
    await client.connect();
    // The build in the background holds a lock, and this call returns at once while it is held.
    for (;;) {
      await buildConcurrentIndexes(client);
      const built = await client.query(
        `SELECT count(*)::int AS n FROM pg_index WHERE indexrelid IN (to_regclass('idx_content_tail_c'), to_regclass('idx_chunks_sync_cursor'), to_regclass('idx_kgt_import_c')) AND indisvalid`);
      if (built.rows[0].n === 3) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    await runUnrestricted(() => tenantTx(pool, TENANT, async (c: any) => {
      await c.query(
        `INSERT INTO memory_metadata (tenant, id, source_type, title, mtime, indexed_at, author_sub)
         SELECT $1, md5(n::text)::uuid::text, 'session', 'Session ' || n, n, n, $3 FROM generate_series(1, $2::int) n
         UNION ALL SELECT $1, $4, 'session', $4, 1, 1, $3`, [TENANT, SESSIONS, AUTHOR.sub, ACTIVE]);
      await c.query(
        `INSERT INTO content_cache (tenant, id, source_type, content_json, mtime, msg_count)
         SELECT $1, md5(n::text)::uuid::text, 'session', '{"v":6,"messages":[],"subagents":[],"o":1}', n, 0 FROM generate_series(1, $2::int) n
         UNION ALL
         SELECT $1, md5(n::text)::uuid::text || '#0000000000', 'session_tail', $3, n, 0 FROM generate_series(1, $2::int) n`,
        [TENANT, SESSIONS, JSON.stringify(markerTail(6, 1, 1))]);
      await c.query(
        `INSERT INTO content_cache (tenant, id, source_type, content_json, mtime, msg_count)
         VALUES ($1, $2, 'session', '{"v":6,"messages":[1,2,3,4,5,6,7],"subagents":[],"o":1}', 1, $3)`, [TENANT, ACTIVE, BASE_MESSAGES]);
      for (const id of [ACTIVE, rebuildTailId(ACTIVE), NESTED]) {
        await c.query(
          `INSERT INTO content_cache (tenant, id, source_type, content_json, mtime, msg_count)
           SELECT $1, $2 || '#' || lpad(n::text, 10, '0'), 'session_tail', '{"v":6,"base":0,"o":' || n || ',"lastLine":' || n || ',"messages":[]}', 1, 1
             FROM generate_series(0, $3::int) n`, [TENANT, id, SEGMENTS]);
      }
      await c.query(
        `INSERT INTO memory_chunks (tenant, chunk_id, item_id, source_type, title, text, mtime, author_sub)
         SELECT $1, $2 || ':sync:' || n, $2, 'session', 't', repeat('word' || n || ' ', 60), 1, $4 FROM generate_series(1, $3::int) n`,
        [TENANT, ACTIVE, CHUNKS, AUTHOR.sub]);
      // One object that many facts share, among objects that have one fact each.
      await c.query(
        `INSERT INTO kg_triples (tenant, id, subject, predicate, object, valid_from, author_sub)
         SELECT $1, 'common' || n, 'session_' || n, 'uses', 'common', '2026-12-01', $3 FROM generate_series(1, $2::int) n
         UNION ALL
         SELECT $1, 'single' || n, 'project_' || n % 20, 'uses', 'object_' || n, '2026-12-01', $3 FROM generate_series(1, $2::int * 5) n`,
        [TENANT, FACTS, AUTHOR.sub]);
    }));
    await client.query('VACUUM ANALYZE memory_metadata, content_cache, memory_chunks, kg_triples');
  }, 60_000);

  afterAll(async () => { await store?.close(); await client?.end(); });

  /** The blocks of the statements on `table` that `run` sends, and what `run` gives. */
  async function blocksOf<T>(table: string, run: () => Promise<T>): Promise<{ blocks: number; result: T }> {
    const sent: Array<{ sql: string; params: unknown[] }> = [];
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
      if (typeof args[0] === 'string' && args[0].includes(table)) sent.push({ sql: args[0], params: args[1] });
      return (query as any).apply(this, args);
    } as typeof query;
    let result: T;
    try { result = await asAuthor(run); } finally { pg.Client.prototype.query = query; }
    expect(sent.length).toBeGreaterThan(0);
    let blocks = 0;
    for (const { sql, params } of sent) {
      const explain = () => tenantQuery(pool, TENANT, `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
      // The store reads segments with no viewer, and chunks as the member.
      const { rows } = await (table === 'content_cache' ? runUnrestricted(explain) : asAuthor(explain));
      const plan = rows[0]['QUERY PLAN'][0];
      blocks += plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks'];
    }
    return { blocks, result };
  }

  test('the state of an appended session and of its staged rebuild', async () => {
    const ids = [ACTIVE, rebuildTailId(ACTIVE), 'no-such-session'];
    const { blocks, result } = await blocksOf('content_cache', () => store.getSessionTailStates(ids)) as any;
    expect([...result.keys()].sort()).toEqual([ACTIVE, rebuildTailId(ACTIVE)].sort());
    expect(result.get(ACTIVE)).toMatchObject({ seq: SEGMENTS, o: SEGMENTS, lastLine: SEGMENTS });
    expect(blocks).toBeLessThanOrEqual(MAX_BLOCKS);
  });

  test('the number of the last chunk of a session', async () => {
    const { blocks, result } = await blocksOf('memory_chunks', () => store.maxSyncChunkIndexMany([ACTIVE, 'no-such-session'])) as any;
    expect([...result]).toEqual([[ACTIVE, CHUNKS]]);
    expect(blocks).toBeLessThanOrEqual(MAX_BLOCKS);
  });

  test('the message count of a session', async () => {
    const { blocks, result } = await blocksOf('content_cache', () => store.sessionMessageCounts([ACTIVE])) as any;
    expect([...result]).toEqual([[ACTIVE, BASE_MESSAGES + SEGMENTS + 1]]);
    expect(blocks).toBeLessThanOrEqual(MAX_BLOCKS);
  });

  test('the lookup of new facts about an object that many facts share', async () => {
    const facts = [1, FACTS].map((n) => ({ subject: `session_${n}`, predicate: 'uses', object: 'common', valid_from: '2026-12-01' }));
    for (let n = 0; n < NEW_FACTS; n++) facts.push({ subject: `new_${n}`, predicate: 'uses', object: 'common', valid_from: '2026-12-01' });
    const read = async (sql: string, params: unknown[]) => (await tenantQuery(pool, TENANT, sql, params)).rows;
    const { blocks, result } = await blocksOf('kg_triples', () => importKgTriples(async () => [], read, TENANT, facts as any));
    expect(result).toEqual({ inserted: NEW_FACTS, exists: 2 });
    expect(blocks).toBeLessThanOrEqual(4 * facts.length);
  });

  test('a session id that starts another one, with a # after it, keeps its own segments', async () => {
    const page = await asAuthor(() => store.getSessionPage(ACTIVE, { offset: 0, limit: 1 })) as any;
    expect(page.total).toBe(BASE_MESSAGES + SEGMENTS + 1);
    const states = await asAuthor(() => store.getSessionTailStates([ACTIVE, NESTED])) as any;
    expect(states.get(ACTIVE)).toMatchObject({ seq: SEGMENTS });
    expect(states.get(NESTED)).toMatchObject({ seq: SEGMENTS });
  });
});
