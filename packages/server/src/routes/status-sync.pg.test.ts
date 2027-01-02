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
import { vacuumUntilVisible } from '@chat-recall/engine/test-support/visible-pages.js';
import { createStore } from '../imports.js';
import router from './status.js';

const PG_URL = pgTestUrl();
const TENANT = `status_sync_${process.pid}`;
const ALICE = { sub: 'alice', device: 'dev-1' };
const SESSIONS = 10_000;
const PLANS = 2_000;
const TABLES = ['memory_metadata', 'raw_sessions'];
const READ = [...TABLES, 'item_totals'];

interface Sent { sql: string; params: unknown[]; viewer: string }

(PG_URL ? describe : describe.skip)('GET /api/status/sync (postgres)', () => {
  const saved = process.env.CHAT_RECALL_STORAGE;
  let client: pg.Client;
  let pool: Awaited<ReturnType<typeof openPgPool>>;
  let app: express.Express;

  const clean = () => runUnrestricted(async () => {
    for (const table of [...READ, 'team_project_shares']) {
      await tenantQuery(pool, TENANT, `DELETE FROM ${table} WHERE ${table === 'team_project_shares' ? 'team_slug' : 'tenant'}=$1`, [TENANT]);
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
        `INSERT INTO memory_metadata (tenant, id, source_type, title, content_preview, project_id, project_path, mtime, indexed_at, author_sub)
         SELECT $1, md5(n::text)::uuid::text, CASE WHEN n <= $2::int THEN 'session' ELSE 'plan' END, 'Item ' || n,
                repeat('text ', 100), 'git:example.com/acme/app-' || n % 50, '/Users/alice/code/app-' || n % 50, n, n, $4
           FROM generate_series(1, $2::int + $3::int) n
         UNION ALL SELECT $1, 'bob-private', 'session', 'Private', '', 'git:example.com/acme/private', '/Users/bob/code/private', 20001, 1, 'bob'
         UNION ALL SELECT $1, 'bob-shared', 'session', 'Shared', '', 'git:example.com/acme/shared', '/Users/bob/code/shared', 20000, 1, 'bob'`,
        [TENANT, SESSIONS, PLANS, ALICE.sub]);
      await c.query(
        `INSERT INTO raw_sessions (tenant, session_id, tool, mtime, size, gz, object_key, captured_at, project_id, project_path, scan_mark)
         SELECT $1, id, 'claude', 1, 100, NULL, repeat('key', 20) || id, 1, 'git:example.com/acme/app', '/Users/alice/code/example', repeat('m', 100)
           FROM (SELECT id FROM memory_metadata WHERE tenant=$1 AND source_type='session' UNION ALL SELECT 'no-session') s`,
        [TENANT]);
      await c.query(
        `INSERT INTO team_project_shares (team_slug, owner_sub, project_id, shared_at) VALUES ($1, 'bob', 'git:example.com/acme/shared', 1)`, [TENANT]);
    }));
    await vacuumUntilVisible(TENANT, TABLES);
  }, 60_000);

  afterAll(async () => {
    if (pool) await clean();
    await client?.end();
    await closePgPools();
    process.env.CHAT_RECALL_STORAGE = saved;
  });

  /** What the call gives, and the statements on the two tables that it sends. */
  async function sentBy<T>(call: () => Promise<T>): Promise<{ result: T; sent: Sent[] }> {
    const sent: Sent[] = [];
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
      if (typeof args[0] === 'string' && READ.some((table) => args[0].includes(table))) {
        sent.push({ sql: args[0], params: args[1], viewer: viewerGuc() });
      }
      return (query as any).apply(this, args);
    } as typeof query;
    try {
      return { result: await call(), sent };
    } finally { pg.Client.prototype.query = query; }
  }

  /** What the route answers, and its statements. */
  async function status(): Promise<{ body: any; sent: Sent[] }> {
    const { result, sent } = await sentBy(() => request(app).get('/api/status/sync'));
    expect(result.status).toBe(200);
    return { body: result.body, sent };
  }

  /** The sessions of each project, as GET /api/status reads them, and the statements. */
  const projects = () => sentBy(() => runWithTenant(TENANT, () => runWithAuthor(ALICE, async () => {
    const store = await createStore();
    try { return await store.sessionProjectCounts(); } finally { await store.close(); }
  })));

  /** The blocks that the statements with this text read. */
  async function blocks(text: string, from: () => Promise<{ sent: Sent[] }> = status): Promise<number> {
    const sent = (await from()).sent.filter(({ sql }) => sql.includes(text));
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

  // The items gave 1,241 blocks from the table and 267 from an index. The kept sums are a few rows.
  test('the count by source type reads the kept sums', async () => {
    expect(await blocks('GROUP BY source_type')).toBeLessThan(10);
  });

  // The items gave 349 blocks from the table and 12 from an index.
  test('the count of the sessions of each project reads the kept sums', async () => {
    const { result } = await projects();
    expect(result.total).toBe(SESSIONS + 1);
    expect(Object.keys(result.projects)).toHaveLength(51);
    expect(result.projects['/Users/alice/code/app-7']).toBe(SESSIONS / 50);
    expect(result.projects['/Users/bob/code/shared']).toBe(1);
    expect(await blocks('GROUP BY project_path', projects)).toBeLessThan(10);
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
    const chunks = await client.query(`SELECT reloptions FROM pg_class WHERE oid = 'memory_chunks'::regclass`);
    expect(chunks.rows[0].reloptions).toContain('autovacuum_vacuum_scale_factor=0.05');
  });
});
