/**
 * The kept sums of the search chunks (munhq/chat-recall#79) equal a count of the chunks after each write, and each
 * member gets the sums of the items that the member sees.
 *
 * Gated on DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import pg from 'pg';
import { pgAdminUrl } from '../../test-support/pg-urls.js';
import { openPgPool, tenantQuery } from './pg-pool.js';
import { PgStore } from './pg.js';
import { PgVectorStore } from './vector.js';

const PG_URL = process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;
const T = `chunk_totals_${process.pid}`;

(PG_URL ? describe : describe.skip)('chunk_totals (#79)', () => {
  let sudo: pg.Pool;
  let pool: Awaited<ReturnType<typeof openPgPool>>;
  let fts: PgStore;
  const sql = async (text: string, params: unknown[] = []) => (await sudo.query(text, params)).rows;
  /** Write as the worker that sees each author, through the row security of the application. */
  const write = (text: string, params: unknown[] = []) => tenantQuery(pool, T, text, [T, ...params]);

  /** The stats that a viewer gets, and the same numbers from a count under the policies. */
  async function statsOf(viewer: string) {
    const as = async (text: string) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.tenant', $1, true), set_config('app.viewer', $2, true)`, [T, viewer]);
        return (await client.query(text, [T])).rows;
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    };
    return {
      kept: await as(`SELECT source_type, sum(items)::int AS items, sum(chunks)::int AS chunks FROM chunk_totals WHERE tenant=$1 GROUP BY 1 HAVING sum(chunks) > 0 ORDER BY 1`),
      counted: await as(`SELECT source_type, count(DISTINCT item_id)::int AS items, count(*)::int AS chunks FROM memory_chunks WHERE tenant=$1 GROUP BY 1 ORDER BY 1`),
    };
  }
  async function agree() {
    expect((await write('SELECT * FROM chunk_totals_wrong($1)')).rows).toEqual([]);
    for (const viewer of ['*', 'ann', 'ben', 'nobody']) {
      const { kept, counted } = await statsOf(viewer);
      expect(kept, viewer).toEqual(counted);
    }
  }
  const item = (id: string, author: string | null, project = 'p1', type = 'session') => write(
    `INSERT INTO memory_metadata (tenant, id, source_type, title, indexed_at, author_sub, project_id) VALUES ($1,$2,$3,'t',1,$4,$5)
     ON CONFLICT (tenant, id, source_type) DO UPDATE SET author_sub=excluded.author_sub, project_id=excluded.project_id`, [id, type, author, project]);
  const chunks = (id: string, n: number, author: string | null, type = 'session', kind = 'user') => write(
    `INSERT INTO memory_chunks (tenant, chunk_id, item_id, source_type, text, chunk_type, author_sub)
     SELECT $1, $2 || ':' || k, $2, $3, 'words', $5, $6 FROM generate_series(1, $4::int) k ON CONFLICT (tenant, chunk_id) DO UPDATE SET text=excluded.text`, [id, type, n, kind, author]);

  beforeAll(async () => {
    sudo = new pg.Pool({ connectionString: pgAdminUrl() });
    fts = new PgStore(PG_URL!, T);
    await fts.init();
    pool = await openPgPool(PG_URL!);
  }, 60_000);
  afterAll(async () => {
    for (const table of ['memory_chunks', 'memory_metadata', 'item_chunks', 'chunk_totals']) await sql(`DELETE FROM ${table} WHERE tenant=$1`, [T]); // desk: allow Q-PERF-5 four tables of a test
    await sql(`DELETE FROM team_project_shares WHERE team_slug=$1`, [T]);
    await fts.close();
    await sudo.end();
  });

  test('each write of chunks and items changes the sums in its transaction', async () => {
    await item('a', 'ann');
    await chunks('a', 3, 'ann');
    await agree();
    // The chunks come before the item, and a statement writes old and new chunks.
    await chunks('b', 2, 'ben', 'plan');
    await item('b', 'ben', 'p2', 'plan');
    await chunks('b', 5, 'ben', 'plan', 'assistant');
    await item('open', null);
    await chunks('open', 1, 'ann');
    await agree();
    expect((await statsOf('ann')).kept).toEqual([{ source_type: 'session', items: 2, chunks: 4 }]);
    // A vector, a trivial session and an empty text leave the list of the worker.
    await write(`UPDATE memory_chunks SET has_vector=true WHERE tenant=$1 AND chunk_id='a:1'`);
    await write(`UPDATE memory_chunks SET trivial=true WHERE tenant=$1 AND item_id='open'`);
    await write(`UPDATE memory_chunks SET text='' WHERE tenant=$1 AND chunk_id='b:1'`);
    await write(`UPDATE memory_chunks SET chunk_type='user' WHERE tenant=$1 AND chunk_id='b:4'`);
    await agree();
    expect(await sql(`SELECT sum(pending)::int AS pending, sum(pending_all)::int AS pending_all FROM chunk_totals WHERE tenant=$1`, [T])).toEqual([{ pending: 4, pending_all: 6 }]);
    // A write that rolls back changes nothing.
    await expect(write(`WITH gone AS (DELETE FROM memory_chunks WHERE tenant=$1 RETURNING 1) SELECT 1 / (count(*) - count(*)) FROM gone`)).rejects.toThrow(/division by zero/);
    await agree();
  }, 60_000);

  test('a shared project, a new author and a deleted item change who sees the sums', async () => {
    await sql(`INSERT INTO team_project_shares (team_slug, owner_sub, project_id, scope, shared_at) VALUES ($1, 'ben', 'p2', 'full', 1)`, [T]);
    await agree();
    expect((await statsOf('ann')).kept.map((r) => r.source_type)).toEqual(['plan', 'session']);
    await item('b', 'ben', 'p3', 'plan');
    await agree();
    await item('open', 'ann');
    await agree();
    await write(`DELETE FROM memory_metadata WHERE tenant=$1 AND id='a'`);
    await agree();
    await write(`DELETE FROM memory_chunks WHERE tenant=$1 AND item_id='a'`);
    await agree();
    expect(await sql(`SELECT item_id FROM item_chunks WHERE tenant=$1 ORDER BY 1`, [T])).toEqual([{ item_id: 'b' }, { item_id: 'open' }]);
  }, 60_000);

  test('the fold keeps the sums, also for two workers and a write at the same time', async () => {
    for (let k = 0; k < 60; k++) await chunks(`many-${k}`, 1, 'ann'); // desk: allow Q-PERF-5 each statement must add its own row
    const rows = async () => Number((await sql(`SELECT count(*) AS n FROM chunk_totals WHERE tenant=$1`, [T]))[0].n);
    const before = await rows();
    expect(before).toBeGreaterThan(50);
    await Promise.all([write('SELECT chunk_totals_fold($1)'), write('SELECT chunk_totals_fold($1)'), chunks('late', 2, 'ann')]);
    expect(await rows()).toBeLessThan(before / 2);
    await agree();
  }, 60_000);

  test('getStats reads the sums, and no chunk', async () => {
    const vectors = new PgVectorStore(null as never, PG_URL!, T);
    await vectors.init();
    const stats = await vectors.getStats();
    const [all] = await sql(`SELECT count(*)::int AS chunks, count(DISTINCT (source_type, item_id))::int AS items FROM memory_chunks WHERE tenant=$1`, [T]);
    expect(stats).toMatchObject({ totalChunks: all.chunks, totalItems: all.items });
    expect(await fts.getFTSCount()).toBe(all.chunks);
    const plan = (await write(`EXPLAIN (FORMAT TEXT) SELECT source_type, SUM(chunks) FROM chunk_totals WHERE tenant=$1 GROUP BY source_type`)).rows.map((r: Record<string, string>) => r['QUERY PLAN']).join('\n');
    expect(plan).not.toContain('memory_chunks');
  }, 60_000);

  test('the compare finds a sum that is wrong', async () => {
    await sql(`INSERT INTO chunk_totals (tenant, source_type, chunks) VALUES ($1, 'session', 7)`, [T]);
    const wrong = (await write('SELECT * FROM chunk_totals_wrong($1)')).rows;
    expect(wrong).toHaveLength(1);
    expect(wrong[0].kind).toBe('session:chunks');
    expect(Number(wrong[0].kept) - Number(wrong[0].counted)).toBe(7);
  }, 30_000);
});
