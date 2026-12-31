/**
 * GET /api/projects/tree reads the list of projects from one index.
 *
 * On 2026-12-30 the p95 of the route was 1,052 ms over 6 hours, and 19 requests took
 * 0.5 to 3.2 s while the disk of the database was busy (issue #111). The route sent two
 * statements, the counts and the paths. Neither the author, which the row policy needs, nor
 * the path was in the index, so both statements read the blocks of the table.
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
import router from './projects.js';

const PG_URL = pgTestUrl();
const TENANT = `tree_${process.pid}`;
const ALICE = { sub: 'alice', device: 'dev-1' };
const ITEMS = 10_000;
const PROJECTS = 500;
const HIDDEN = 300;
const MAX_BLOCKS = 400;

interface Node { id: string; name: string; totalCount: number; lastMtime?: number; children: Node[] }

(PG_URL ? describe : describe.skip)('GET /api/projects/tree (postgres)', () => {
  const saved = process.env.CHAT_RECALL_STORAGE;
  let client: pg.Client;
  let pool: Awaited<ReturnType<typeof openPgPool>>;
  let app: express.Express;

  const asAlice = <T>(fn: () => Promise<T>) => runWithAuthor(ALICE, fn);
  const clean = () => runUnrestricted(() => tenantQuery(pool, TENANT, 'DELETE FROM memory_metadata WHERE tenant=$1', [TENANT]));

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
    app.use('/api/projects', router);

    await clean();
    await runUnrestricted(() => tenantTx(pool, TENANT, async (c: any) => {
      // The test server commits asynchronously, and VACUUM marks a page as visible to all
      // only when the commit of its rows is in the log. Production commits synchronously.
      await c.query('SET LOCAL synchronous_commit = on');
      await c.query(
        `INSERT INTO memory_metadata (tenant, id, source_type, title, project_id, project_path, content_preview, mtime, indexed_at, author_sub)
         SELECT $1, md5(n::text), 'session', 'Session ' || n, 'git:example.com/acme/app-' || n % $3, '/home/user/code/app-' || n % $3,
                repeat('text ', 100), n, n, $4
           FROM generate_series(1, $2::int) n
         UNION ALL
         SELECT $1, 'hidden-' || n, 'session', 'Hidden ' || n, 'git:example.com/acme/app-1', '/home/bob/code/app-1', '', 1000000 + n, n, 'bob'
           FROM generate_series(1, $5::int) n
         UNION ALL
         SELECT $1, 'hidden-project', 'session', 'Hidden', 'git:example.com/acme/hidden', '/home/bob/code/hidden', '', 1, 1, 'bob'`,
        [TENANT, ITEMS, PROJECTS, ALICE.sub, HIDDEN]);
      const local = (id: string, path: string, mtime: number) => c.query(
        `INSERT INTO memory_metadata (tenant, id, source_type, title, project_id, project_path, mtime, indexed_at, author_sub)
         VALUES ($1, $2, 'session', $2, 'git-local:0123456789abcdef', $3, $4, 1, $5)`, [TENANT, id, path, mtime, ALICE.sub]);
      await local('local-1', '/home/user/code/old-name', 1);
      await local('local-2', '/home/user/code/new-name', 20);
      await local('local-3', '', 300);
    }));
    // VACUUM leaves a page out while a transaction of another test file is older than its rows, and each
    // row of such a page costs a read of the table. On 2026-12-31 that gave 910 blocks.
    for (;;) {
      await client.query('VACUUM ANALYZE memory_metadata');
      const { rows } = await client.query(
        `SELECT relallvisible >= 0.9 * relpages AS visible FROM pg_class WHERE oid = 'memory_metadata'::regclass`);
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

  /** What the route answers, and the statements on the table of the items that it sends. */
  async function tree(): Promise<{ nodes: Node[]; totalCount: number; sent: Array<{ sql: string; params: unknown[] }> }> {
    const sent: Array<{ sql: string; params: unknown[] }> = [];
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
      if (typeof args[0] === 'string' && args[0].includes('memory_metadata')) sent.push({ sql: args[0], params: args[1] });
      return (query as any).apply(this, args);
    } as typeof query;
    try {
      const res = await request(app).get('/api/projects/tree');
      expect(res.status).toBe(200);
      return { ...res.body, sent };
    } finally { pg.Client.prototype.query = query; }
  }

  async function blocks(): Promise<number> {
    const { sent } = await tree();
    expect(sent.length).toBeGreaterThan(0);
    let total = 0;
    for (const { sql, params } of sent) {
      const { rows } = await asAlice(() => tenantQuery(pool, TENANT, `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params));
      const plan = rows[0]['QUERY PLAN'][0].Plan;
      total += plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];
    }
    return total;
  }

  test('each project has the count, the time and the name of the rows that the member sees', async () => {
    const { nodes, totalCount } = await tree();
    expect(totalCount).toBe(ITEMS + 3);
    expect(nodes).toHaveLength(PROJECTS + 1);
    const byId = new Map(nodes.map((n) => [n.id, n]));
    expect(byId.get('git:example.com/acme/app-1')).toMatchObject({ totalCount: ITEMS / PROJECTS, lastMtime: ITEMS - PROJECTS + 1 });
    expect(byId.has('git:example.com/acme/hidden')).toBe(false);
    // The newest row has no path, so the name comes from the newest row that has one.
    expect(byId.get('git-local:0123456789abcdef')).toMatchObject({ name: 'new-name', totalCount: 3, lastMtime: 300 });
  });

  test(`the tree of ${ITEMS} items reads fewer than ${MAX_BLOCKS} blocks`, async () => {
    expect(await blocks()).toBeLessThan(MAX_BLOCKS);
  });

  test(`the tree reads fewer than ${MAX_BLOCKS} blocks after a sync of 50 sessions`, async () => {
    await runUnrestricted(() => tenantQuery(pool, TENANT,
      `UPDATE memory_metadata SET mtime = mtime + 1 WHERE tenant=$1 AND id IN (SELECT md5(n::text) FROM generate_series(1, 50) n)`, [TENANT]));
    expect(await blocks()).toBeLessThan(MAX_BLOCKS);
  });
});
