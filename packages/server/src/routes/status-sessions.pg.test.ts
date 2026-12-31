/**
 * GET /api/status/sessions reads the sessions and their conversations from two indexes.
 *
 * On 2026-12-31 the p95 of the route was 1,434 ms over 6 hours (issue #117). In the slowest
 * request the statement that looks for sessions with no conversation took 1,625 of 1,647 ms.
 * It read the table for the author, which the row policy needs, and it looked in the index
 * of the conversations one time for each session.
 *
 * The test takes the statements that the route sends, and reads the blocks of each one
 * from EXPLAIN (ANALYZE, BUFFERS) with the viewer that the route had.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import pg from 'pg';
import { buildConcurrentIndexes, closePgPools, ensurePgSchema, openPgPool, tenantQuery, tenantTx, viewerGuc } from '@chat-recall/engine/core/store/pg-pool.js';
import { runUnrestricted, runWithAuthor, runWithTenant } from '@chat-recall/engine/core/store/tenant-context.js';
import { pgTestUrl } from '@chat-recall/engine/test-support/pg-urls.js';
import router from './status.js';

const PG_URL = pgTestUrl();
const TENANT = `status_sessions_${process.pid}`;
const ALICE = { sub: 'alice', device: 'dev-1' };
const SESSIONS = 10_000;
/**
 * Two passes over idx_mm_session_feed and one over idx_content_present read about 1,000 blocks.
 * A read of the table for each session adds 10,000.
 */
const MAX_BLOCKS = 2_000;
const TABLES = ['memory_metadata', 'content_cache'];

interface Sent { sql: string; params: unknown[]; viewer: string }

(PG_URL ? describe : describe.skip)('GET /api/status/sessions (postgres)', () => {
  const saved = process.env.CHAT_RECALL_STORAGE;
  let client: pg.Client;
  let pool: Awaited<ReturnType<typeof openPgPool>>;
  let app: express.Express;

  const clean = () => runUnrestricted(async () => {
    for (const table of [...TABLES, 'raw_sessions', 'session_tombstones']) {
      await tenantQuery(pool, TENANT, `DELETE FROM ${table} WHERE tenant=$1`, [TENANT]);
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
    app.use('/api/status', router);

    await clean();
    await runUnrestricted(() => tenantTx(pool, TENANT, async (c: any) => {
      await c.query('SET LOCAL synchronous_commit = on');
      await c.query(
        `INSERT INTO memory_metadata (tenant, id, source_type, title, content_preview, project_id, mtime, indexed_at, author_sub)
         SELECT $1, md5(n::text)::uuid::text, 'session', 'Session ' || n, repeat('text ', 100), 'git:example.com/acme/app-' || n % 50, n, n, $3
           FROM generate_series(1, $2::int) n
         UNION ALL SELECT $1, 'no-row', 'session', 'No row', '', '', 20001, 1, $3
         UNION ALL SELECT $1, 'no-body', 'session', 'No body', '', '', 20000, 1, $3
         UNION ALL SELECT $1, 'hidden-empty', 'session', 'Hidden', '', '', 20002, 1, 'bob'
         UNION ALL SELECT $1, 'a-plan', 'plan', 'Plan', '', '', 20003, 1, $3`,
        [TENANT, SESSIONS, ALICE.sub]);
      await c.query(
        `INSERT INTO content_cache (tenant, id, source_type, content_json, object_key, mtime)
         SELECT $1, md5(n::text)::uuid::text, 'session', CASE WHEN n % 2 = 0 THEN '{}' ELSE '' END, CASE WHEN n % 2 = 0 THEN '' ELSE 'key-' || n END, n
           FROM generate_series(1, $2::int) n
         UNION ALL
         SELECT $1, md5(n::text)::uuid::text || '#0000000000', 'session_tail', '{}', '', n FROM generate_series(1, $2::int) n
         UNION ALL SELECT $1, 'no-body', 'session', '', '', 1`,
        [TENANT, SESSIONS]);
      // The first archive row is whole, and the second one lost its key in a restore.
      await c.query(
        `INSERT INTO raw_sessions (tenant, session_id, tool, mtime, size, gz, object_key, captured_at)
         SELECT $1, md5(n::text)::uuid::text, 'claude', n, 100, NULL, CASE WHEN n = 1 THEN 'key-1' ELSE '' END, 1 FROM generate_series(1, 2) n`,
        [TENANT]);
      await c.query(`INSERT INTO session_tombstones (tenant, session_id, deleted_at) VALUES ($1, 'deleted-1', 1)`, [TENANT]);
    }));
    // VACUUM leaves a page out until the commit of its rows is in the log on the disk, and while a
    // transaction of another test file is older than its rows.
    for (;;) {
      await client.query(`VACUUM ANALYZE ${TABLES.join(', ')}`);
      const { rows } = await client.query(
        `SELECT bool_and(relallvisible >= 0.9 * relpages) AS visible FROM pg_class WHERE oid = ANY($1::regclass[])`, [TABLES]);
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

  /** What the route answers, and the statements on the two tables that it sends. */
  async function list(): Promise<{ body: any; sent: Sent[] }> {
    const sent: Sent[] = [];
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
      if (typeof args[0] === 'string' && TABLES.some((table) => args[0].includes(table))) {
        sent.push({ sql: args[0], params: args[1], viewer: viewerGuc() });
      }
      return (query as any).apply(this, args);
    } as typeof query;
    try {
      const res = await request(app).get('/api/status/sessions');
      expect(res.status).toBe(200);
      return { body: res.body, sent };
    } finally { pg.Client.prototype.query = query; }
  }

  async function blocks(): Promise<number> {
    const { sent } = await list();
    expect(sent.some(({ sql }) => sql.includes('content_cache'))).toBe(true);
    let total = 0;
    for (const { sql, params, viewer } of sent) {
      const explain = () => tenantTx(pool, TENANT, async (c: any) => {
        // The value of the production server. The default of 4 is for a disk with a moving head.
        await c.query('SET LOCAL random_page_cost = 1.1');
        return c.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
      });
      const { rows } = await (viewer === '*' ? runUnrestricted(explain) : runWithAuthor(ALICE, explain));
      const plan = rows[0]['QUERY PLAN'][0].Plan;
      total += plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];
    }
    return total;
  }

  test('the answer has the sessions of the member, the deleted ones and the ones to send again', async () => {
    const { body } = await list();
    expect(body.count).toBe(SESSIONS + 2);
    expect(body.sessions.slice(0, 3).map((s: any) => s.mtime)).toEqual([20001, 20000, SESSIONS]);
    expect(body.sessions.some((s: any) => s.id === 'hidden-empty' || s.id === 'a-plan')).toBe(false);
    expect(body.deleted).toEqual(['deleted-1']);
    const { rows } = await client.query(`SELECT md5('2')::uuid::text AS id`);
    expect([...body.empty].sort()).toEqual([rows[0].id, 'no-body', 'no-row'].sort());
  });

  test(`the list of ${SESSIONS} sessions reads fewer than ${MAX_BLOCKS} blocks`, async () => {
    expect(await blocks()).toBeLessThan(MAX_BLOCKS);
  });

  test(`the list reads fewer than ${MAX_BLOCKS} blocks after a sync of 50 sessions`, async () => {
    for (const table of TABLES) {
      await runUnrestricted(() => tenantQuery(pool, TENANT,
        `UPDATE ${table} SET mtime = mtime + 1 WHERE tenant=$1 AND source_type='session' AND id IN (SELECT md5(n::text)::uuid::text FROM generate_series(1, 50) n)`, [TENANT]));
    }
    expect(await blocks()).toBeLessThan(MAX_BLOCKS);
  });

  test('a vacuum of the two tables runs after 2% of the rows changed', async () => {
    const { rows } = await client.query(`SELECT reloptions FROM pg_class WHERE oid = ANY($1::regclass[])`, [TABLES]);
    expect(rows).toHaveLength(TABLES.length);
    for (const { reloptions } of rows) {
      expect(reloptions).toEqual(expect.arrayContaining(['autovacuum_vacuum_scale_factor=0.02', 'autovacuum_vacuum_insert_scale_factor=0.02']));
    }
  });
});
