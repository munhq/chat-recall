/**
 * The word list of a chunk is in its row, so a search ranks its matches with no read of an out-of-line value (#95).
 *
 * On 2027-01-01 the ranking statement took 1,028 and 3,224 ms in two traces of production: 3,219 searches read 5.9
 * million out-of-line blocks from the disk. The test writes chunks as the older version stored them, lets the worker
 * move their lists, and reads the blocks of the same search before and after.
 *
 * Gated on DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import pg from 'pg';
import { pgAdminUrl, pgTestUrl } from '../../test-support/pg-urls.js';
import { buildConcurrentIndexes, closePgPools, ensurePgSchema, moveWordLists, openPgPool, tenantTx } from './pg-pool.js';
import { PgStore } from './pg.js';
import { runUnrestricted } from './tenant-context.js';

const PG_URL = pgTestUrl();
const T = `word_lists_${process.pid}`;
const CHUNKS = 3_000;
const QUERY = 'quokka deploy';

(PG_URL ? describe : describe.skip)('the word lists of the chunks (#95)', () => {
  let sudo: pg.Pool;
  let pool: Awaited<ReturnType<typeof openPgPool>>;
  let store: PgStore;
  const sql = async (text: string, params: unknown[] = []) => (await sudo.query(text, params)).rows;
  const outside = async () => (await sql(`SELECT count(*)::int AS n FROM memory_chunks WHERE tenant=$1 AND pg_column_toast_chunk_id(tsv) IS NOT NULL`, [T]))[0].n as number;
  const content = async () => (await sql(`SELECT md5(string_agg(chunk_id || md5(text) || md5(tsv::text), '' ORDER BY chunk_id)) AS sum FROM memory_chunks WHERE tenant=$1`, [T]))[0].sum as string;

  /** The results of a search, and the plan of each of its statements as the role that the row policies apply to. */
  async function search(query: string) {
    const sent: Array<{ text: string; params: unknown[] }> = [];
    const target = store as unknown as { qr: (text: string, params: unknown[]) => Promise<unknown[]> };
    const qr = target.qr.bind(store);
    target.qr = (text, params) => { sent.push({ text, params: [...params] }); return qr(text, params); };
    let found;
    try { found = await runUnrestricted(() => store.searchFTS(query, { topK: 10 })); } finally { target.qr = qr; }
    const plan = async (part: string) => {
      const { text, params } = sent.find((one) => one.text.includes(part))!;
      const nodes: Array<Record<string, any>> = [];
      const walk = (node: Record<string, any>) => { nodes.push(node); (node.Plans ?? []).forEach(walk); };
      const rows = await runUnrestricted(() => tenantTx(pool, T, async (c: any) => (await c.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, params)).rows));
      walk(rows[0]['QUERY PLAN'][0].Plan);
      return { nodes, blocks: nodes[0]['Shared Hit Blocks'] + nodes[0]['Shared Read Blocks'] };
    };
    return { items: found.map((r: any) => r.itemId), rank: await plan('ts_rank('), titles: await plan('user_title ILIKE') };
  }

  beforeAll(async () => {
    await ensurePgSchema(PG_URL!);
    sudo = new pg.Pool({ connectionString: pgAdminUrl(), max: 1 });
    store = new PgStore(PG_URL!, T);
    await store.init();
    pool = await openPgPool(PG_URL!);
    await sql(`ALTER FUNCTION pg_catalog.ts_match_vq(tsvector, tsquery) LEAKPROOF`);
    for (;;) {
      await buildConcurrentIndexes(sudo);
      const [{ n }] = await sql(`SELECT count(*)::int AS n FROM pg_index WHERE indexrelid IN (to_regclass('idx_chunks_tenant_tsv_time'), to_regclass('idx_session_titles')) AND indisvalid`);
      if (n === 2) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    await sql(`INSERT INTO tenants (tenant, created_at) VALUES ($1, 1) ON CONFLICT DO NOTHING`, [T]);
    // The rows of the version before: each list is out of line.
    await sql(`ALTER TABLE memory_chunks ALTER COLUMN tsv SET STORAGE EXTENDED`);
    await sql(
      `INSERT INTO memory_chunks (tenant, chunk_id, item_id, source_type, title, text, chunk_type, mtime)
       SELECT $1, 'c' || lpad(g::text, 5, '0'), 's' || g / 10, 'session', 'a session',
              CASE WHEN g % 3 = 0 THEN 'quokka ' ELSE '' END || repeat('deploy ', 1 + g % 5) || (SELECT string_agg('w' || ((g * 31 + n * 7919) % 50000), ' ') FROM generate_series(1, 250) n),
              'user', $2::bigint - g * 60000 FROM generate_series(1, $3::int) g`, [T, Date.now(), CHUNKS]);
    await sql(`ALTER TABLE memory_chunks ALTER COLUMN tsv SET STORAGE MAIN`);
    await sql(
      `INSERT INTO memory_metadata (tenant, id, source_type, title, mtime, indexed_at)
       SELECT $1, 's' || g, 'session', 'a session', g, 1 FROM generate_series(0, 3000) g`, [T]);
    await sql(
      `INSERT INTO session_metadata (tenant, session_id, first_prompt, summary, mtime, indexed_at, user_title, tool_title)
       SELECT $1, 's' || g, repeat('words of the prompt ', 20), repeat('words of the summary ', 20), g, 1, CASE WHEN g = 7 THEN 'the quokka deploy' END, 'a title ' || g FROM generate_series(0, 3000) g`, [T]);
    await sql('VACUUM ANALYZE memory_chunks');
    // The store builds its other indexes in the background, and VACUUM marks no page while such a build holds a snapshot.
    for (;;) {
      await sql('VACUUM ANALYZE session_metadata'); // desk: allow Q-PERF-5 the test waits for the end of the builds
      // The pages of the other tests can be visible before the pages of this one: 337 blocks were read on 2027-01-01.
      const [{ hidden }] = await sql(`SELECT relpages - relallvisible AS hidden FROM pg_class WHERE oid = 'session_metadata'::regclass`);
      if (hidden <= 20) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    await sql('VACUUM ANALYZE memory_metadata');
  }, 120_000);
  afterAll(async () => {
    for (const table of ['memory_chunks', 'memory_metadata', 'session_metadata', 'tenants', 'word_list_moves']) await sql(`DELETE FROM ${table} WHERE tenant=$1`, [T]); // desk: allow Q-PERF-5 five tables of a test
    await store.close();
    await sudo.end();
    await closePgPools();
  });

  test('the worker moves the lists, a search finds the same, and it reads a part of the blocks', async () => {
    expect(await outside()).toBe(CHUNKS);
    const [before, old] = [await content(), await search(QUERY)];
    let [looked, moved] = [0, 0];
    for (let pass; (pass = await moveWordLists(PG_URL!, 700)) !== null;) { looked += pass.looked; moved += pass.moved; }
    expect([looked, moved]).toEqual([CHUNKS, CHUNKS]);
    expect(await outside()).toBe(0);
    expect(await content()).toBe(before);
    expect(await sql(`SELECT * FROM chunk_totals_wrong($1)`, [T])).toEqual([]);
    // The worker is done, so its next pass reads no chunk.
    expect(await moveWordLists(PG_URL!)).toBeNull();

    await sql('VACUUM ANALYZE memory_chunks');
    const now = await search(QUERY);
    expect(now.items).toEqual(old.items);
    expect(now.items[0]).toBe('s7');
    // Each of the 1,000 matches had its list in two other blocks or more.
    expect(old.rank.blocks - now.rank.blocks).toBeGreaterThan(2 * (CHUNKS / 3));
    // No sort goes to the disk.
    expect(now.rank.nodes.filter((node) => node['Sort Space Type'] === 'Disk')).toEqual([]);
    expect(now.rank.nodes.map((node) => node['Node Type'])).toContain('Tid Scan');
  }, 110_000);

  test('a new chunk has its list in the row, also with a long text', async () => {
    await sql(
      `INSERT INTO memory_chunks (tenant, chunk_id, item_id, source_type, text, mtime)
       SELECT $1, 'new' || g, 'new', 'session', (SELECT string_agg(md5((g * 1000 + n)::text), ' ') FROM generate_series(1, 60 * g) n), 1 FROM generate_series(1, 2) g`, [T]);
    expect(await outside()).toBe(0);
  }, 30_000);

  test('the search by title reads the small index', async () => {
    const { titles, items } = await search('the quokka deploy');
    expect(items[0]).toBe('s7');
    const read = titles.nodes.find((node) => node['Relation Name'] === 'session_metadata')!;
    expect(read['Index Name']).toBe('idx_session_titles');
    expect(titles.blocks).toBeLessThan(100);
  }, 30_000);
});
