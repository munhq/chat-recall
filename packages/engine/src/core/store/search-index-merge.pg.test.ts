/**
 * An insert of chunks merges no pending list of a search index (issue #62).
 *
 * With the default limit of 4 MB, the insert that fills the list merges it: 2.3 to 11.7 s in
 * 31 syncs of production. gin_clean_pending_list returns the number of pages that it took
 * from the list, so a count above 4 MB proves that the inserts before it merged nothing.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { buildConcurrentIndexes, closePgPools, ensurePgSchema, mergePendingSearchEntries } from './pg-pool.js';
import { pgTestUrl } from '../../test-support/pg-urls.js';

const PG_URL = pgTestUrl();
const TENANT = `index_merge_${process.pid}`;
const [TSV, TRGM] = ['idx_chunks_tenant_tsv_time', 'idx_chunks_tenant_trgm'];
const LIMIT = ['gin_pending_list_limit=16384'];
const DEFAULT_LIMIT_PAGES = (4 * 1024) / 8;

(PG_URL ? describe : describe.skip)('the pending lists of the search indexes (postgres)', () => {
  let client: pg.Client;

  /** Each index with its options and the version of its row in the catalog. */
  const indexes = async (): Promise<Array<{ relname: string; reloptions: string[] | null; version: string }>> => (await client.query(
    `SELECT relname, reloptions, c.xmin::text AS version FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
      WHERE relname = ANY($1::text[]) AND indisvalid ORDER BY relname DESC`, [[TSV, TRGM]])).rows;

  beforeAll(async () => {
    await ensurePgSchema(PG_URL!);
    client = new pg.Client({ connectionString: PG_URL });
    await client.connect();
    await client.query(`SELECT set_config('app.tenant', $1, false), set_config('app.viewer', '*', false)`, [TENANT]);
    // The build in the background holds a lock, and this call returns at once while it is held.
    for (;;) {
      await buildConcurrentIndexes(client);
      if ((await indexes()).filter((i) => i.reloptions).length === 2) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    // Autovacuum merges the lists too, at a time that this test cannot know.
    await client.query('ALTER TABLE memory_chunks SET (autovacuum_enabled = false)');
  });

  afterAll(async () => {
    await client?.end();
    await closePgPools();
  });

  test('an insert past the default limit leaves its entries to the pass, and the pass empties both lists', async () => {
    await mergePendingSearchEntries(PG_URL!);
    for (let first = 0; first < 200; first += 10) {
      await client.query(
        `INSERT INTO memory_chunks (tenant, chunk_id, item_id, source_type, title, text, mtime)
         SELECT $1, 'c' || n, 'item', 'session', '', (SELECT string_agg(md5(n || ':' || k), '') FROM generate_series(1, 63) k), 1
           FROM generate_series($2::int, $2::int + 9) n`, [TENANT, first]);
    }
    const [tsv, trgm] = await mergePendingSearchEntries(PG_URL!);
    expect(tsv).toMatchObject({ index: TSV });
    expect(tsv.pages).toBeGreaterThan(0);
    expect(trgm).toMatchObject({ index: TRGM });
    expect(trgm.pages).toBeGreaterThan(DEFAULT_LIMIT_PAGES);

    expect((await mergePendingSearchEntries(PG_URL!)).map((m) => m.pages)).toEqual([0, 0]);
  });

  test('a start sets the limit of both indexes one time', async () => {
    const before = await indexes();
    expect(before.map((i) => i.reloptions)).toEqual([LIMIT, LIMIT]);
    await buildConcurrentIndexes(client);
    expect(await indexes()).toEqual(before);
  });
});
