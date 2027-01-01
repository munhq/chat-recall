/**
 * The wake-up of a session reads the important chunks of its project, and only those.
 *
 * In the 30 hours before 2027-01-01 20:00 UTC, the median of GET /api/memory/wake-up was
 * 3,081 ms in 39 requests. The filter on the project had no index, so the statement read the
 * chunks of the whole account in the order of their importance (issue #95).
 *
 * The test reads the blocks of each statement that the store sends from EXPLAIN (ANALYZE, BUFFERS),
 * as the role that the row policies apply to.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { createStore } from './index.js';
import { buildConcurrentIndexes, ensurePgSchema, openPgPool, tenantQuery, tenantTx } from './pg-pool.js';
import { runUnrestricted, runWithAuthor } from './tenant-context.js';
import { pgTestUrl } from '../../test-support/pg-urls.js';

const PG_URL = pgTestUrl();
const TENANT = `important_${process.pid}`;
const MEMBER = { sub: 'member-1', device: 'dev-1' };
const OTHER = 'member-2';
const CHUNKS = 40_000;
const PROJECTS = 40;
const FEW = 5;
const LIMIT = 30;
const MAX_BLOCKS = 600;
// A few index pages and at most LIMIT chunks for each path. The table has about 9,270 blocks.
const MAX_BLOCKS_ALL_PATHS = (PROJECTS + 2) * (LIMIT + 12);

(PG_URL ? describe : describe.skip)('the important chunks of a project (postgres)', () => {
  let client: pg.Client;
  let pool: Awaited<ReturnType<typeof openPgPool>>;
  let store: any;
  const asMember = <T>(fn: () => Promise<T>) => runWithAuthor(MEMBER, fn);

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
      const built = await client.query(`SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('idx_chunks_important_project') AND indisvalid`);
      if (built.rowCount) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    const add = (c: any, count: number, item: string, type: string, path: string, source: string, author: string) => c.query(
      `INSERT INTO memory_chunks (tenant, chunk_id, item_id, source_type, title, text, chunk_type, project_path, mtime, author_sub)
       SELECT $1, $3 || ':' || n, $3, $6, 't' || n, repeat(md5(n::text), 20), $4, replace($5, '%n', (n % ${PROJECTS})::text), n, $7
         FROM generate_series(1, $2::int) n`, [TENANT, count, item, type, path, source, author]);
    await runUnrestricted(() => tenantTx(pool, TENANT, async (c: any) => {
      await add(c, CHUNKS, 'many', 'user:decision:imp4', '/home/user/code/project-%n', 'session', MEMBER.sub);
      await add(c, CHUNKS, 'plain', 'user', '/home/user/code/project-%n', 'session', MEMBER.sub);
      await add(c, FEW, 'few', 'user:decision:imp5', '/home/user/code/Example_App', 'session', MEMBER.sub);
      await add(c, FEW, 'few-old', 'user:decision:imp4', '/home/user/work/example_app-2', 'plan', MEMBER.sub);
      await add(c, FEW, 'few-history', 'user:decision:imp5', '/home/user/code/Example_App', 'history', MEMBER.sub);
      await add(c, FEW, 'few-hidden', 'user:decision:imp5', '/home/user/code/Example_App', 'session', OTHER);
      await add(c, FEW, 'near-name', 'user:decision:imp5', '/home/user/code/exampleXapp', 'session', MEMBER.sub);
    }));
    await client.query('VACUUM ANALYZE memory_chunks');
  }, 110_000);

  afterAll(async () => { await store?.close(); await client?.end(); });

  /** The blocks that the statement of `topImportantChunks` reads, and its result. */
  async function wakeUp(projectIdFilter?: string): Promise<{ blocks: number; hits: any[] }> {
    const sent: Array<{ sql: string; params: unknown[] }> = [];
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
      if (typeof args[0] === 'string' && args[0].includes('memory_chunks')) sent.push({ sql: args[0], params: args[1] });
      return (query as any).apply(this, args);
    } as typeof query;
    let hits: any[];
    try {
      hits = await asMember(() => store.topImportantChunks({
        limit: LIMIT, minImportance: 4, projectIdFilter, sourceTypes: ['session', 'plan', 'claude_md', 'diary'],
      }));
    } finally { pg.Client.prototype.query = query; }
    expect(sent).toHaveLength(1);
    const { rows } = await asMember(() => tenantQuery(pool, TENANT, `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sent[0]!.sql}`, sent[0]!.params));
    const plan = rows[0]['QUERY PLAN'][0].Plan;
    return { blocks: plan['Shared Hit Blocks'] + plan['Shared Read Blocks'], hits };
  }

  test('a project with few important chunks', async () => {
    const { blocks, hits } = await wakeUp('example_app');
    expect(hits.map((h) => `${h.itemId}:${h.mtime}`)).toEqual(
      [5, 4, 3, 2, 1].map((n) => `few:${n}`).concat([5, 4, 3, 2, 1].map((n) => `few-old:${n}`)));
    expect(hits[0].text).toHaveLength(640);
    expect(blocks).toBeLessThanOrEqual(MAX_BLOCKS);
  });

  test('a project that no chunk names', async () => {
    const { blocks, hits } = await wakeUp('no-such-project');
    expect(hits).toEqual([]);
    expect(blocks).toBeLessThanOrEqual(MAX_BLOCKS);
  });

  test('a filter that matches every project', async () => {
    const { blocks, hits } = await wakeUp('/code/');
    expect(hits).toHaveLength(LIMIT);
    expect(hits.slice(0, 2 * FEW).every((h) => h.chunkType.endsWith('imp5'))).toBe(true);
    expect(hits[2 * FEW].mtime).toBe(CHUNKS);
    expect(blocks).toBeLessThanOrEqual(MAX_BLOCKS_ALL_PATHS);
  });

  test('no filter', async () => {
    const { blocks, hits } = await wakeUp();
    expect(hits).toHaveLength(LIMIT);
    expect(blocks).toBeLessThanOrEqual(MAX_BLOCKS);
  });
});
