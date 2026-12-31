/**
 * GET /api/conversations/recent counts and pages the sessions in one index.
 *
 * On 2026-12-31 the p95 of the route was 781 ms over 6 hours (issue #118). In the four slow
 * requests of that day the count of the sessions took 81 to 415 ms, and the read of the
 * outcomes of the page took 97 to 279 ms. Both read one block of a table for each session.
 *
 * The test takes the statements that the route sends, and reads the blocks of each one
 * from EXPLAIN (ANALYZE, BUFFERS) as the member that asks.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import pg from 'pg';
import { buildConcurrentIndexes, closePgPools, ensurePgSchema, openPgPool, tenantQuery, tenantTx } from '@chat-recall/engine/core/store/pg-pool.js';
import { runUnrestricted, runWithAuthor, runWithTenant } from '@chat-recall/engine/core/store/tenant-context.js';
import { pgTestUrl } from '@chat-recall/engine/test-support/pg-urls.js';
import router from './conversations.js';

const PG_URL = pgTestUrl();
const TENANT = `recent_${process.pid}`;
const OTHER = `other_${process.pid}`;
const ALICE = { sub: 'alice', device: 'dev-1' };
const SESSIONS = 10_000;
const PROJECTS = 50;
const HIDDEN = 300;
const HOUR = 3_600_000;

(PG_URL ? describe : describe.skip)('GET /api/conversations/recent (postgres)', () => {
  const saved = process.env.CHAT_RECALL_STORAGE;
  const now = Date.now();
  let client: pg.Client;
  let pool: Awaited<ReturnType<typeof openPgPool>>;
  let app: express.Express;

  const asAlice = <T>(fn: () => Promise<T>) => runWithAuthor(ALICE, fn);
  const clean = () => runUnrestricted(async () => {
    for (const tenant of [TENANT, OTHER]) {
      for (const t of ['session_outcome_cache', 'session_metadata', 'memory_metadata']) {
        await tenantQuery(pool, tenant, `DELETE FROM ${t} WHERE tenant=$1`, [tenant]);
      }
    }
  });

  beforeAll(async () => {
    process.env.CHAT_RECALL_STORAGE = 'postgres';
    const url = PG_URL!;
    await ensurePgSchema(url);
    pool = await openPgPool(url);
    client = new pg.Client({ connectionString: url });
    await client.connect();
    // The build in the background holds a lock, and this call returns at once while it is
    // held. The last index of the list is there when the build is complete.
    for (;;) {
      await buildConcurrentIndexes(client);
      const built = await client.query(
        `SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('idx_kgt_import_c') AND indisvalid`);
      if (built.rowCount) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    app = express();
    app.use((_req, _res, next) => { runWithTenant(TENANT, () => runWithAuthor(ALICE, () => next())); });
    app.use('/api/conversations', router);

    await clean();
    await runUnrestricted(() => tenantTx(pool, TENANT, async (c: any) => {
      // The test server commits asynchronously, and VACUUM marks a page as visible to all
      // only when the commit of its rows is in the log. Production commits synchronously.
      await c.query('SET LOCAL synchronous_commit = on');
      // One session for each hour, in the order of a hash: the sessions of a page are in different blocks.
      await c.query(
        `INSERT INTO memory_metadata (tenant, id, source_type, title, project_id, project_path, content_preview, mtime, indexed_at, author_sub, extra_json)
         SELECT $1, md5(n::text), 'session', 'Session ' || n, 'git:example.com/acme/app-' || n % $3, '/home/user/code/app-' || n % $3,
                repeat('text ', 100), $6::bigint - n * 3600000::bigint, n, $4, '{"tool":"claude"}'
           FROM generate_series(1, $2::int) n
         UNION ALL
         SELECT $1, 'hidden-' || n, 'session', 'Hidden ' || n, 'git:example.com/acme/app-1', '/home/bob/code/app-1', '', $6::bigint, n, 'bob', '{}'
           FROM generate_series(1, $5::int) n
          ORDER BY 2`,
        [TENANT, SESSIONS, PROJECTS, ALICE.sub, HIDDEN, now]);
      await c.query(
        `INSERT INTO session_outcome_cache (tenant, session_id, tool, status, reason, file_mtime, file_size, file_count, lines_added, lines_removed, commits, classified_at)
         SELECT tenant, id, 'claude', 'shipped', repeat('reason ', 20), mtime, 1, 2, 30, 4, 1, 1 FROM memory_metadata WHERE tenant=$1`, [TENANT]);
    }));
    // The table holds the rows of other accounts too, so a scan of the whole table is not the cheapest read.
    await runUnrestricted(() => tenantTx(pool, OTHER, async (c: any) => {
      await c.query('SET LOCAL synchronous_commit = on');
      await c.query(
        `INSERT INTO memory_metadata (tenant, id, source_type, title, project_id, project_path, content_preview, mtime, indexed_at, author_sub)
         SELECT $1, md5(n::text), 'session', 'Session ' || n, 'git:example.com/acme/other', '/home/bob/code/other', repeat('text ', 100), n, n, 'bob'
           FROM generate_series(1, $2::int) n`, [OTHER, 2 * SESSIONS]);
    }));
    // VACUUM leaves a page out while a transaction of another test file is older than its rows, and each
    // row of such a page costs a read of the table.
    for (;;) {
      await client.query('VACUUM ANALYZE memory_metadata, session_outcome_cache');
      const { rows } = await client.query(
        `SELECT bool_and(relallvisible >= 0.9 * relpages) AS visible FROM pg_class
          WHERE oid IN ('memory_metadata'::regclass, 'session_outcome_cache'::regclass)`);
      if (rows[0].visible) break;
      await new Promise((done) => setTimeout(done, 100));
    }
  }, 60_000);

  afterAll(async () => {
    if (pool) await clean();
    await client?.end();
    await closePgPools();
    process.env.CHAT_RECALL_STORAGE = saved;
  });

  /** What the route answers, and the blocks that each of its statements on the sessions reads. */
  async function recent(query: string): Promise<{ body: any; blocks: { count: number; page: number; outcomes: number } }> {
    const sent: Array<{ sql: string; params: unknown[]; elevated: boolean }> = [];
    const viewers = new WeakMap<pg.Client, unknown>();
    const send = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
      const sql = typeof args[0] === 'string' ? args[0] : '';
      if (sql.includes("set_config('app.viewer'")) viewers.set(this, args[1][1]);
      if (/FROM (memory_metadata|session_outcome_cache)/.test(sql)) sent.push({ sql, params: args[1], elevated: viewers.get(this) === '*' });
      return (send as any).apply(this, args);
    } as typeof send;
    let body: any;
    try {
      const res = await request(app).get(`/api/conversations/recent?${query}`);
      expect(res.status).toBe(200);
      body = res.body;
    } finally { pg.Client.prototype.query = send; }
    const blocks = { count: 0, page: 0, outcomes: 0 };
    for (const { sql, params, elevated } of sent) {
      const { rows } = await (elevated ? runUnrestricted : asAlice)(() => tenantQuery(pool, TENANT, `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params));
      const plan = rows[0]['QUERY PLAN'][0].Plan;
      const part = sql.includes('session_outcome_cache') ? 'outcomes' : sql.includes('COUNT(*)') ? 'count' : 'page';
      blocks[part] += plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];
    }
    return { body, blocks };
  }

  test('the page and the total hold the sessions that the member sees, newest first', async () => {
    const { body } = await recent('limit=200&since_hours=2400');
    expect(body).toMatchObject({ total: 2399, count: 200, hasMore: true });
    expect(body.sessions.some((s: any) => s.sessionId.startsWith('hidden-'))).toBe(false);
    const times = body.sessions.map((s: any) => s.fileMtime);
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(times[0]).toBe(now - HOUR);
    expect(body.sessions[0].outcome).toEqual({ status: 'shipped', files: 2, linesAdded: 30, linesRemoved: 4, commits: 1 });
  });

  test('a name gives the pages of its sessions, newest first', async () => {
    const first = (await recent('limit=8&project=app-7')).body;
    const second = (await recent('limit=8&offset=8&project=app-7')).body;
    expect(first).toMatchObject({ total: SESSIONS / PROJECTS, count: 8, hasMore: true });
    const hours = [...first.sessions, ...second.sessions].map((s: any) => (now - s.fileMtime) / HOUR);
    expect(hours).toEqual(Array.from({ length: 16 }, (_, i) => 7 + i * PROJECTS));
    expect((await recent('limit=8&project=/home/bob')).body).toMatchObject({ total: 0, count: 0 });
  });

  test('a page of 200 from the sessions of 100 days reads fewer blocks than the limits', async () => {
    const { blocks } = await recent('limit=200&since_hours=2400');
    expect(blocks.count).toBeLessThan(100);
    expect(blocks.outcomes).toBeLessThan(600);
  });

  test(`a page by name of ${SESSIONS} sessions reads fewer blocks than the limits`, async () => {
    const { blocks } = await recent('limit=8&project=app-7');
    expect(blocks.count).toBeLessThan(300);
    expect(blocks.page).toBeLessThan(100);
    expect(blocks.outcomes).toBeLessThan(40);
  });
});
