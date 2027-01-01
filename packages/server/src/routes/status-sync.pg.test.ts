/**
 * GET /api/status/sync counts the items and the archives of a member from indexes.
 *
 * On 2026-12-31 the p95 of the route was 552 ms over 6 hours (issue #121). In the slowest
 * request the count of the items by source type took 2,384 of 2,609 ms, and in another one
 * the count of the archives took 662 of 788 ms. Both read a table for the columns that the
 * row policies need.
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
const TENANT = `status_sync_${process.pid}`;
const ALICE = { sub: 'alice', device: 'dev-1' };
const SESSIONS = 10_000;
const PLANS = 2_000;
const TABLES = ['memory_metadata', 'raw_sessions'];

interface Sent { sql: string; params: unknown[]; viewer: string }

(PG_URL ? describe : describe.skip)('GET /api/status/sync (postgres)', () => {
  const saved = process.env.CHAT_RECALL_STORAGE;
  let client: pg.Client;
  let pool: Awaited<ReturnType<typeof openPgPool>>;
  let app: express.Express;

  const clean = () => runUnrestricted(async () => {
    for (const table of [...TABLES, 'team_project_shares']) {
      await tenantQuery(pool, TENANT, `DELETE FROM ${table} WHERE ${table === 'team_project_shares' ? 'team_slug' : 'tenant'}=$1`, [TENANT]);
    }
  });

  /** VACUUM leaves a page out while a transaction of another test file is older than its rows. */
  async function vacuum() {
    for (;;) {
      await client.query(`VACUUM ANALYZE ${TABLES.join(', ')}`);
      const { rows } = await client.query(
        `SELECT bool_and(relallvisible >= 0.9 * relpages) AS visible FROM pg_class WHERE oid = ANY($1::regclass[])`, [TABLES]);
      if (rows[0].visible) break;
      await new Promise((done) => setTimeout(done, 100));
    }
  }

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
         SELECT $1, md5(n::text)::uuid::text, CASE WHEN n <= $2::int THEN 'session' ELSE 'plan' END, 'Item ' || n,
                repeat('text ', 100), 'git:example.com/acme/app-' || n % 50, n, n, $4
           FROM generate_series(1, $2::int + $3::int) n
         UNION ALL SELECT $1, 'bob-private', 'session', 'Private', '', 'git:example.com/acme/private', 20001, 1, 'bob'
         UNION ALL SELECT $1, 'bob-shared', 'session', 'Shared', '', 'git:example.com/acme/shared', 20000, 1, 'bob'`,
        [TENANT, SESSIONS, PLANS, ALICE.sub]);
      await c.query(
        `INSERT INTO raw_sessions (tenant, session_id, tool, mtime, size, gz, object_key, captured_at, project_id, project_path, scan_mark)
         SELECT $1, id, 'claude', 1, 100, NULL, repeat('key', 20) || id, 1, 'git:example.com/acme/app', '/Users/alice/code/example', repeat('m', 100)
           FROM (SELECT id FROM memory_metadata WHERE tenant=$1 AND source_type='session' UNION ALL SELECT 'no-session') s`,
        [TENANT]);
      await c.query(
        `INSERT INTO team_project_shares (team_slug, owner_sub, project_id, shared_at) VALUES ($1, 'bob', 'git:example.com/acme/shared', 1)`, [TENANT]);
    }));
    await vacuum();
  }, 60_000);

  afterAll(async () => {
    if (pool) await clean();
    await client?.end();
    await closePgPools();
    process.env.CHAT_RECALL_STORAGE = saved;
  });

  /** What the route answers, and the statements on the two tables that it sends. */
  async function status(): Promise<{ body: any; sent: Sent[] }> {
    const sent: Sent[] = [];
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
      if (typeof args[0] === 'string' && TABLES.some((table) => args[0].includes(table))) {
        sent.push({ sql: args[0], params: args[1], viewer: viewerGuc() });
      }
      return (query as any).apply(this, args);
    } as typeof query;
    try {
      const res = await request(app).get('/api/status/sync');
      expect(res.status).toBe(200);
      return { body: res.body, sent };
    } finally { pg.Client.prototype.query = query; }
  }

  /** The blocks that the statements with this text read. */
  async function blocks(text: string): Promise<number> {
    const sent = (await status()).sent.filter(({ sql }) => sql.includes(text));
    expect(sent.length).toBeGreaterThan(0);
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

  test('the answer counts the items and the archives that the member can see', async () => {
    const { body } = await status();
    expect(body).toMatchObject({ sessions: SESSIONS + 1, rawArchived: SESSIONS + 1, sourceTypes: { session: SESSIONS + 1, plan: PLANS } });
    expect(body.newestSessionAgeMs).toBeGreaterThan(0);
  });

  // The table gave 1,241 blocks, and idx_mm_source_items gives 267.
  test('the count by source type reads an index', async () => {
    expect(await blocks('GROUP BY source_type')).toBeLessThan(300);
  });

  // The table gave 791 blocks. The primary key and idx_mm_session_feed give 421.
  test('the count of the archives reads indexes', async () => {
    expect(await blocks('raw_sessions')).toBeLessThan(600);
  });

  test('a vacuum of the two tables runs after 2% of the rows changed', async () => {
    const { rows } = await client.query(`SELECT reloptions FROM pg_class WHERE oid = ANY($1::regclass[])`, [TABLES]);
    expect(rows).toHaveLength(TABLES.length);
    for (const { reloptions } of rows) {
      expect(reloptions).toEqual(expect.arrayContaining(['autovacuum_vacuum_scale_factor=0.02', 'autovacuum_vacuum_insert_scale_factor=0.02']));
    }
  });
});
