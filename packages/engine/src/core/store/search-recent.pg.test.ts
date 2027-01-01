/**
 * A search for a common word reads the newest matches only, and finds what a read of every match finds (#95).
 *
 * The rank takes the newest 3,000 matches. Before the index held the time, the search read the row of each match to find
 * it: 23,615 blocks for a word in 30,000 of 300,000 chunks.
 *
 * Gated on DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import pg from 'pg';
import { pgAdminUrl, pgTestUrl } from '../../test-support/pg-urls.js';
import { buildConcurrentIndexes, closePgPools, ensurePgSchema, openPgPool, tenantTx } from './pg-pool.js';
import { PgStore } from './pg.js';
import { runWithAuthor } from './tenant-context.js';

const PG_URL = pgTestUrl();
const T = `recent_${process.pid}`;
const CHUNKS = 40_000;
const INDEX = 'idx_chunks_tenant_tsv_time';

(PG_URL ? describe : describe.skip)('a search reads the newest matches (#95)', () => {
  let sudo: pg.Pool;
  let pool: Awaited<ReturnType<typeof openPgPool>>;
  let store: PgStore;
  const sql = async (text: string, params: unknown[] = []) => (await sudo.query(text, params)).rows;
  const asMember = <R>(fn: () => R) => runWithAuthor({ sub: 'alice' } as Parameters<typeof runWithAuthor>[0], fn);

  /** The items of a search and the cost of each statement that ranks, as a member that the row policies apply to. */
  async function search(query: string, times = true) {
    const sent: Array<{ text: string; params: unknown[] }> = [];
    const target = store as unknown as { qr: (text: string, params: unknown[]) => Promise<any[]>; wordSample: () => Promise<any> };
    const { qr, wordSample } = target;
    target.qr = (text, params) => {
      if (text.includes('ts_rank(')) sent.push({ text, params: [...params] });
      return qr.call(store, text, params);
    };
    if (!times) target.wordSample = async () => ({ ...(await wordSample.call(store)), times: [] });
    let found;
    try { found = await asMember(() => store.searchFTS(query, { topK: 20 })); } finally { target.qr = qr; target.wordSample = wordSample; }
    const ranks = [];
    for (const { text, params } of sent) {
      const [row] = await asMember(() => tenantTx(pool, T, async (c: any) => (await c.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, params)).rows)); // desk: allow Q-PERF-5 a test reads the plan of each statement
      const { Plan: plan, 'Execution Time': ms } = row['QUERY PLAN'][0];
      ranks.push({ ms, blocks: plan['Shared Hit Blocks'] + plan['Shared Read Blocks'], recent: text.includes('AND mtime >='), index: JSON.stringify(plan).includes(INDEX) });
    }
    return { items: found.map((r) => r.itemId), ranks };
  }

  beforeAll(async () => {
    await ensurePgSchema(PG_URL!);
    sudo = new pg.Pool({ connectionString: pgAdminUrl(), max: 1 });
    store = new PgStore(PG_URL!, T);
    await store.init();
    pool = await openPgPool(PG_URL!);
    await sql('ALTER FUNCTION pg_catalog.ts_match_vq(tsvector, tsquery) LEAKPROOF');
    await sql('INSERT INTO tenants (tenant, created_at) VALUES ($1, 1) ON CONFLICT DO NOTHING', [T]);
    // 'quokka' is in half of the chunks of all times. 'wombat' is in the older half only, so its start time is wrong.
    // 'numbat' is in a third of the newest 8,000 chunks and in each older one, so its first start time is too late.
    await sql(
      `INSERT INTO memory_chunks (tenant, chunk_id, item_id, source_type, title, text, chunk_type, mtime, author_sub)
       SELECT $1, 'c' || g, 's' || g, 'session', 'a session',
              repeat('quokka ', CASE WHEN g % 2 = 0 THEN 1 + g % 7 ELSE 0 END) || CASE WHEN g > $3::int / 2 THEN 'wombat ' ELSE '' END ||
              CASE WHEN g > 8000 OR g % 3 = 0 THEN repeat('numbat ', 1 + g % 5) ELSE '' END ||
              (SELECT string_agg('w' || ((g * 31 + n * 7919) % 50000), ' ') FROM generate_series(1, 20 + g % 11) n),
              'user', $2::bigint - g::bigint * 60000, 'alice' FROM generate_series(1, $3::int) g`, [T, Date.now(), CHUNKS]);
    for (;;) {
      await buildConcurrentIndexes(sudo);
      if ((await sql('SELECT 1 FROM pg_index WHERE indexrelid = to_regclass($1) AND indisvalid', [INDEX])).length) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    await sql('VACUUM ANALYZE memory_chunks');
  }, 120_000);

  afterAll(async () => {
    for (const table of ['memory_chunks', 'tenants']) await sql(`DELETE FROM ${table} WHERE tenant=$1`, [T]); // desk: allow Q-PERF-5 two tables of a test
    await store.close();
    await sudo.end();
    await closePgPools();
  });

  test('a common word gives the same items from a part of the blocks', async () => {
    const all = await search('quokka', false);
    const recent = await search('quokka');
    console.log('the rank of a common word, all times and recent:', all.ranks, recent.ranks);
    expect(recent.items).toHaveLength(20);
    expect(recent.items).toEqual(all.items);
    expect(all.ranks.map((r) => r.recent)).toEqual([false]);
    expect(recent.ranks).toMatchObject([{ recent: true, index: true }]);
    expect(recent.ranks[0].blocks).toBeLessThan(all.ranks[0].blocks);
  }, 60_000);

  test('a word that the new chunks do not hold is found in the older ones', async () => {
    const all = await search('wombat', false);
    const recent = await search('wombat');
    expect(recent.items).toHaveLength(20);
    expect(recent.items).toEqual(all.items);
    expect(recent.ranks.map((r) => r.recent)).toEqual([true, false]);
  }, 60_000);

  test('a word that is rarer in the new chunks is found in two steps, with no read of all times', async () => {
    const all = await search('numbat', false);
    const recent = await search('numbat');
    console.log('the rank of a word that is rarer now, all times and in steps:', all.ranks, recent.ranks);
    expect(recent.items).toHaveLength(20);
    expect(recent.items).toEqual(all.items);
    expect(recent.ranks).toMatchObject([{ recent: true, index: true }, { recent: true, index: true }]);
    expect(recent.ranks[1].blocks).toBeLessThan(all.ranks[0].blocks);
  }, 60_000);

  test('a statement of a member runs with no compile step', async () => {
    const [row] = await asMember(() => tenantTx(pool, T, async (c: any) => (await c.query(`SELECT current_setting('jit') AS jit`)).rows));
    expect(row.jit).toBe('off');
  });
});
