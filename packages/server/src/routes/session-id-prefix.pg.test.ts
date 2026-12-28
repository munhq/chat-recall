/**
 * The search for a short session id reads only the sessions that match.
 *
 * With 10,240 sessions, the search for an unknown id read 602 blocks after a
 * vacuum and 1,198 blocks after an update of the rows: the operators of LIKE are
 * not leakproof, so PostgreSQL applied the row policy to every session first.
 *
 * The test takes the statements that expandSessionId sends, and reads the blocks
 * of each one from EXPLAIN (ANALYZE, BUFFERS) as the same role.
 *
 * It uses DATABASE_URL. With none, it starts a PostgreSQL of its own on Linux x64.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { buildConcurrentIndexes, closePgPools, ensurePgSchema, openPgPool, tenantQuery, tenantTx } from '@chat-recall/engine/core/store/pg-pool.js';
import { pgTestUrl } from '@chat-recall/engine/test-support/pg-urls.js';
import { canEmbedPostgres, embeddedPostgres } from '../../../../test/embedded-postgres.js';
import { expandSessionId } from './conversations.js';

const GIVEN = pgTestUrl();
const TENANT = `prefix_${process.pid}`;
const SESSIONS = 10_000;
const MAX_BLOCKS = 20;

const FULL = 'e3105b00-4529-4576-86ff-9fb9211adb00-x';
const SIBLING = 'e3105b00-aaaa-0000-0000-000000000000';
const OPENCODE = 'opencode_ses_130643791';
const SPECIAL = ['zz_a-1', 'zzXa-2', 'zz%a-3', 'zz\\a-4', 'zzé-5', 'zz\u{1F600}-6'];
const UNKNOWN = ['zzzz-nope', '00000000-ffff', 'ffffffff-ffff-ffff-ffff-ffffffffffff', 'opencode_nope'];

(GIVEN || canEmbedPostgres ? describe : describe.skip)('the search for a short session id (postgres)', () => {
  const saved = process.env.DATABASE_URL;
  let own: { url: string; stop: () => Promise<void> } | undefined;
  let client: pg.Client;
  let pool: Awaited<ReturnType<typeof openPgPool>>;

  const clean = () => tenantQuery(pool, TENANT, 'DELETE FROM memory_metadata WHERE tenant=$1', [TENANT]);

  beforeAll(async () => {
    if (!GIVEN) own = await embeddedPostgres();
    const url = GIVEN ?? own!.url;
    process.env.DATABASE_URL = url;
    await ensurePgSchema(url);
    pool = await openPgPool(url);
    client = new pg.Client({ connectionString: url });
    await client.connect();
    // ensurePgSchema builds the indexes in the background, and that build holds a lock.
    // The call returns at once while the lock is held, so ask until the index is there.
    for (;;) {
      await buildConcurrentIndexes(client);
      const built = await client.query(
        `SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('idx_mm_session_id_c') AND indisvalid`);
      if (built.rowCount) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    await clean();
    await tenantTx(pool, TENANT, async (c) => {
      await c.query(
        `INSERT INTO memory_metadata (tenant, id, source_type, title, project_path, content_preview, file_path, mtime, indexed_at)
         SELECT $1, md5(n::text)::uuid::text, 'session', 'Session ' || n, '/home/user/code/example', repeat('text ', 60), '/x/' || n, n, n
           FROM generate_series(1, $2::int) n`, [TENANT, SESSIONS]);
      for (const id of [FULL, SIBLING, OPENCODE, ...SPECIAL]) {
        await c.query(
          `INSERT INTO memory_metadata (tenant, id, source_type, title, mtime, indexed_at) VALUES ($1, $2, 'session', $2, 1, 1)`, [TENANT, id]);
      }
    });
    await client.query('VACUUM ANALYZE memory_metadata');
  }, 120_000);

  afterAll(async () => {
    if (pool) await clean();
    await client?.end();
    await closePgPools();
    await own?.stop();
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
  });

  /** The statements that expandSessionId sends for this id. */
  async function statements(id: string): Promise<Array<{ sql: string; params: unknown[] }>> {
    const sent: Array<{ sql: string; params: unknown[] }> = [];
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
      if (typeof args[0] === 'string' && args[0].includes('memory_metadata')) sent.push({ sql: args[0], params: args[1] });
      return (query as any).apply(this, args);
    } as typeof query;
    try { await expandSessionId(TENANT, id); } finally { pg.Client.prototype.query = query; }
    return sent;
  }

  async function blocks(id: string): Promise<number> {
    const sent = await statements(id);
    expect(sent).toHaveLength(3);
    let total = 0;
    for (const { sql, params } of sent) {
      const { rows } = await tenantQuery(pool, TENANT, `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
      const plan = rows[0]['QUERY PLAN'][0].Plan;
      total += plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];
    }
    return total;
  }

  test('the row policy applies to the role', async () => {
    const { rows } = await client.query(
      `SELECT rolsuper, rolbypassrls, (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = 'memory_metadata'::regclass) AS policy
         FROM pg_roles WHERE rolname = current_user`);
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, policy: true });
    expect((await client.query('SELECT 1 FROM memory_metadata WHERE tenant=$1 LIMIT 1', [TENANT])).rowCount).toBe(0);
  });

  test('an exact id, a short id and an ambiguous id give their sessions', async () => {
    expect(await expandSessionId(TENANT, FULL)).toEqual({ resolved: FULL });
    expect(await expandSessionId(TENANT, FULL.slice(0, 13))).toEqual({ resolved: FULL });
    expect(await expandSessionId(TENANT, 'ses_130643791')).toEqual({ resolved: OPENCODE });
    // The shortest id is first.
    expect(await expandSessionId(TENANT, 'e3105b00')).toEqual({ ambiguous: [SIBLING, FULL] });
    for (const id of UNKNOWN) expect(await expandSessionId(TENANT, id)).toBeNull();
  });

  test('each prefix gives the sessions that LIKE gave', async () => {
    const ids = (await tenantQuery(pool, TENANT, 'SELECT id FROM memory_metadata WHERE tenant=$1 ORDER BY id LIMIT 20', [TENANT])).rows.map((r: { id: string }) => r.id);
    const prefixes = [...ids.map((id: string) => id.slice(0, 6)), 'zz', 'zz_', 'zz%', 'zz\\', 'zzé', 'zz\u{1F600}', 'opencode', 'E3105B00'];
    for (const prefix of prefixes) {
      const like = prefix.replace(/[\\%_]/g, (c) => `\\${c}`) + '%';
      const before = (await tenantQuery(pool, TENANT,
        `SELECT id FROM memory_metadata WHERE tenant=$1 AND source_type='session' AND id LIKE $2 ESCAPE '\\'`, [TENANT, like])).rows.map((r: { id: string }) => r.id);
      const now = await expandSessionId(TENANT, prefix);
      const found = now === null ? [] : 'resolved' in now ? [now.resolved] : now.ambiguous;
      expect(found, prefix).toHaveLength(Math.min(before.length, 5));
      expect(before, prefix).toEqual(expect.arrayContaining(found));
    }
  });

  test(`an unknown id reads fewer than ${MAX_BLOCKS} blocks`, async () => {
    for (const id of UNKNOWN) expect(await blocks(id), id).toBeLessThan(MAX_BLOCKS);
  });

  test(`an unknown id reads fewer than ${MAX_BLOCKS} blocks after an update of each row`, async () => {
    await tenantQuery(pool, TENANT, 'UPDATE memory_metadata SET mtime = mtime + 1 WHERE tenant=$1', [TENANT]);
    for (const id of UNKNOWN) expect(await blocks(id), id).toBeLessThan(MAX_BLOCKS);
  });
});
