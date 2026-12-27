/**
 * #60: a prompt of 5 words or more is an OR of prefixes, and its common words
 * match a large part of the corpus. `ts_rank` then read the `tsv` of every
 * match. This test runs such a query over 6,000 chunks. It proves that the old
 * sessions with the rare word still come first, and that `ts_rank` gets at most
 * FTS_RANK_CAP rows.
 *
 * Gated on DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import pg from 'pg';
import { pgAdminUrl } from '../../test-support/pg-urls.js';
import { FTS_RANK_CAP, searchUsesIndex } from './fts-terms.js';
import { orPrefixTsQuery } from './pg.js';

const PG_URL = process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;
const T = 'search_long_query';
const CHUNKS = 6_000;
const QUERY = 'deploy the session message result quokkafish';
const DAY = 24 * 60 * 60 * 1000;

(PG_URL ? describe : describe.skip)('searchFTS with a long query (#60)', () => {
  let sudo: any; let store: any;

  beforeAll(async () => {
    sudo = new pg.Pool({ connectionString: pgAdminUrl() });
    const { createStore } = await import('./index.js');
    store = await createStore({ backend: 'postgres', databaseUrl: PG_URL, tenant: T } as any);
    await sudo.query(`DELETE FROM memory_chunks WHERE tenant=$1`, [T]);
    // Each chunk holds the common words and 100 words of its own, so its tsv
    // is stored out of line, as the tsv of a real transcript is.
    await sudo.query(
      `INSERT INTO memory_chunks (tenant, chunk_id, item_id, source_type, title, text, chunk_type, project_path, mtime)
       SELECT $1, 'c' || g, 's' || (g / 10), 'session', 'a session',
              'deploy session message result ' ||
              (SELECT string_agg('w' || ((g * 31 + n * 7919) % 50000), ' ') FROM generate_series(1, 100) n),
              'user', '/home/user/code/example', $2::bigint - g * 60000
         FROM generate_series(1, $3::int) g`, [T, Date.now(), CHUNKS]);
    await sudo.query(
      `INSERT INTO memory_chunks (tenant, chunk_id, item_id, source_type, title, text, chunk_type, project_path, mtime)
       SELECT $1, 'old' || g, 'old' || g, 'session', 'a session', 'the quokkafish deploy', 'user', '/home/user/code/example', $2::bigint
         FROM generate_series(1, 4) g`, [T, Date.now() - 200 * DAY]);
    await sudo.query(`ANALYZE memory_chunks`);
  }, 120_000);

  afterAll(async () => {
    try { await sudo.query(`DELETE FROM memory_chunks WHERE tenant=$1`, [T]); } catch { /* best effort */ }
    await store?.close(); await sudo?.end();
  });

  test('the old sessions with the rare word come first', async () => {
    const got = await store.searchFTS(QUERY, { topK: 10 });
    expect(got.slice(0, 4).map((r: any) => r.itemId).sort()).toEqual(['old1', 'old2', 'old3', 'old4']);
  }, 60_000);

  test('with no word sample the old sessions still come first', async () => {
    const { createStore } = await import('./index.js');
    const plain: any = await createStore({ backend: 'postgres', databaseUrl: PG_URL, tenant: T } as any);
    plain.wordSample = async () => null;
    try {
      const got = await plain.searchFTS(QUERY, { topK: 10 });
      expect(got.slice(0, 4).map((r: any) => r.itemId).sort()).toEqual(['old1', 'old2', 'old3', 'old4']);
    } finally { await plain.close(); }
  }, 60_000);

  test('the index check follows the LEAKPROOF flag of the database', async () => {
    const MATCH = 'pg_catalog.ts_match_vq(tsvector, tsquery)';
    const flag = async () => (await sudo.query(`SELECT proleakproof AS flag FROM pg_proc WHERE oid = '${MATCH}'::regprocedure`)).rows[0].flag;
    const ask = () => searchUsesIndex((sql, params) => store.qr(sql, params));
    const before = await flag();
    try {
      await sudo.query(`ALTER FUNCTION ${MATCH} NOT LEAKPROOF`);
      expect(await ask()).toBe(false);
      await sudo.query(`ALTER FUNCTION ${MATCH} LEAKPROOF`);
      expect(await ask()).toBe(true);
    } finally { await sudo.query(`ALTER FUNCTION ${MATCH} ${before ? '' : 'NOT '}LEAKPROOF`); }
  }, 60_000);

  test('ts_rank gets a bounded number of rows', async () => {
    const ranked: number[] = [];
    const qr = store.qr.bind(store);
    store.qr = async (sql: string, params: unknown[]) => {
      if (sql.includes('ts_rank(')) {
        const inner = sql.slice(sql.indexOf('FROM (\n                       SELECT') + 6, sql.indexOf(') newest'));
        ranked.push((await qr(`SELECT count(*)::int AS n FROM (${inner}) x WHERE $3::text IS NOT NULL AND $4::int > 0 AND $5::int > 0 AND $6::bigint > 0`, params))[0].n);
      }
      return qr(sql, params);
    };
    try { await store.searchFTS('deploy the session message result', { topK: 10 }); } finally { delete store.qr; }
    const all = (await sudo.query(
      `SELECT count(*)::int AS n FROM memory_chunks WHERE tenant=$1 AND tsv @@ to_tsquery('english',$2)`,
      [T, orPrefixTsQuery('deploy the session message result')])).rows[0].n;
    expect(all).toBeGreaterThan(CHUNKS);
    expect(ranked.length).toBeGreaterThan(0);
    expect(Math.max(...ranked)).toBeLessThanOrEqual(FTS_RANK_CAP);
  }, 60_000);
});
