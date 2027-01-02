/**
 * The kept sums of the items (#129): the database changes them in the transaction of each write, and a viewer gets the
 * same numbers as from a count of the items.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import pg from 'pg';
import { pgAdminUrl } from '../../test-support/pg-urls.js';
import { fillItemTotals, openPgPool, tenantQuery } from './pg-pool.js';
import { PgStore } from './pg.js';

const PG_URL = process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;
const T = `item_totals_${process.pid}`;

(PG_URL ? describe : describe.skip)('item_totals (#129)', () => {
  let sudo: pg.Pool;
  let pool: Awaited<ReturnType<typeof openPgPool>>;
  let store: PgStore;
  const sql = async (text: string, params: unknown[] = []) => (await sudo.query(text, params)).rows;
  /** Write as the worker that sees each author, through the row security of the application. */
  const write = (text: string, params: unknown[] = []) => tenantQuery(pool, T, text, [T, ...params]);
  const item = (id: string, author: string | null, project: string, type = 'session') => write(
    `INSERT INTO memory_metadata (tenant, id, source_type, title, indexed_at, author_sub, project_id, project_path) VALUES ($1,$2,$3,'t',1,$4,$5,'/code/' || $5)
     ON CONFLICT (tenant, id, source_type) DO UPDATE SET author_sub=excluded.author_sub, project_id=excluded.project_id, project_path=excluded.project_path`,
    [id, type, author, project]);

  async function read(viewer: string, text: string) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant', $1, true), set_config('app.viewer', $2, true)`, [T, viewer]);
      return (await client.query(text, [T])).rows;
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }
  async function agree() {
    expect((await write('SELECT * FROM item_totals_diff($1)')).rows).toEqual([]);
    for (const viewer of ['*', 'ann', 'ben', 'nobody']) {
      const kept = await read(viewer, `SELECT source_type, project_path, sum(items)::int AS n FROM item_totals WHERE tenant=$1 GROUP BY 1, 2 HAVING sum(items) <> 0 ORDER BY 1, 2`);
      const counted = await read(viewer, `SELECT source_type, project_path, count(*)::int AS n FROM memory_metadata WHERE tenant=$1 GROUP BY 1, 2 ORDER BY 1, 2`);
      expect(kept, viewer).toEqual(counted);
    }
  }
  const rows = async () => Number((await sql(`SELECT count(*) AS n FROM item_totals WHERE tenant=$1`, [T]))[0].n);

  beforeAll(async () => {
    sudo = new pg.Pool({ connectionString: pgAdminUrl() });
    store = new PgStore(PG_URL!, T);
    await store.init();
    pool = await openPgPool(PG_URL!);
  }, 60_000);
  afterAll(async () => {
    for (const table of ['memory_metadata', 'item_totals']) await sql(`DELETE FROM ${table} WHERE tenant=$1`, [T]); // desk: allow Q-PERF-5 two tables of a test
    await sql(`DELETE FROM team_project_shares WHERE team_slug=$1`, [T]);
    await sql(`DELETE FROM tenants WHERE tenant=$1`, [T]);
    await store.close();
    await sudo.end();
  });

  test('each write of items changes the sums in its transaction', async () => {
    await item('a', 'ann', 'p1');
    await item('b', 'ben', 'p2', 'plan');
    await item('open', null, 'p1');
    await agree();
    await sql(`INSERT INTO team_project_shares (team_slug, owner_sub, project_id, shared_at) VALUES ($1, 'ben', 'p2', 1)`, [T]);
    await agree();
    // The item goes to another author and to another project.
    await item('a', 'ben', 'p3');
    await agree();
    await write(`DELETE FROM memory_metadata WHERE tenant=$1 AND id='open'`);
    await agree();
  });

  test('a write that moves no item adds no row', async () => {
    await item('same', 'ann', 'p1');
    const before = await rows();
    await item('same', 'ann', 'p1');
    expect(await rows()).toBe(before);
  });

  test('a fold puts the rows together while a write runs', async () => {
    for (let n = 0; n < 510; n++) await item(`many-${n}`, 'ann', 'p1'); // desk: allow Q-PERF-5 each write makes one row, and the fold starts at 500
    expect(await rows()).toBeGreaterThan(500);
    await Promise.all([write('SELECT item_totals_fold($1)'), write('SELECT item_totals_fold($1)'), item('late', 'ann', 'p1')]);
    expect(await rows()).toBeLessThan(50);
    await agree();
  });

  test('two starts at the same time count the stored items one time', async () => {
    await sql(`INSERT INTO tenants (tenant, created_at) VALUES ($1, 1) ON CONFLICT DO NOTHING`, [T]);
    await sql(`DELETE FROM item_totals WHERE tenant=$1`, [T]);
    await Promise.all([fillItemTotals(pool), fillItemTotals(pool)]);
    await agree();
    const before = await rows();
    await fillItemTotals(pool);
    expect(await rows()).toBe(before);
  });
});
