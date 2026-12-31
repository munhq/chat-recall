/**
 * The start of a session reads only the rows that it needs.
 *
 * On 2026-12-31 the p95 of POST /api/live-sessions/event was 508 ms over 6 hours (issue #113).
 * A new session gets a name, and the check that the name is free read every session of the
 * account two times: by label, and by an id that starts with the label. The two statements
 * took 506 of 552 ms in the slowest trace of that day.
 *
 * The test takes the statements that the route sends, and reads the blocks of each one from
 * EXPLAIN (ANALYZE, BUFFERS) as the same role.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import pg from 'pg';
import { buildConcurrentIndexes, closePgPools, ensurePgSchema, openPgPool, tenantQuery } from '@chat-recall/engine/core/store/pg-pool.js';
import { runWithTenant } from '@chat-recall/engine/core/store/tenant-context.js';
import { pgTestUrl } from '@chat-recall/engine/test-support/pg-urls.js';
import router from './live-sessions.js';

const PG_URL = pgTestUrl();
const TENANT = `live_start_${process.pid}`;
const OWNER = 'alice';
const SESSIONS = 10_000;
const MAX_BLOCKS = 20;
const INDEXES = ['idx_live_sessions_label', 'idx_live_sessions_id_c'];

type Statement = { sql: string; params: unknown[] };

(PG_URL ? describe : describe.skip)('the start of a session with 10,000 sessions (postgres)', () => {
  const saved = process.env.CHAT_RECALL_STORAGE;
  let client: pg.Client;
  let pool: Awaited<ReturnType<typeof openPgPool>>;
  let app: express.Express;

  const clean = () => tenantQuery(pool, TENANT, 'DELETE FROM live_sessions WHERE tenant=$1', [TENANT]);
  const event = (body: object) => request(app).post('/api/live-sessions/event').send(body);

  beforeAll(async () => {
    process.env.CHAT_RECALL_STORAGE = 'postgres';
    await ensurePgSchema(PG_URL!);
    pool = await openPgPool(PG_URL!);
    client = new pg.Client({ connectionString: PG_URL! });
    await client.connect();
    // ensurePgSchema builds the indexes in the background, and that build holds a lock.
    // The call returns at once while the lock is held, so ask until the indexes are there.
    // Without the indexes the wait ends, and the block counts below fail.
    for (let i = 0; i < 100; i++) {
      await buildConcurrentIndexes(client);
      const built = await client.query(
        `SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = ANY($1) AND i.indisvalid`, [INDEXES]);
      if (built.rowCount === INDEXES.length) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    await clean();
    // One of 100 sessions runs, and the others have ended.
    await tenantQuery(pool, TENANT,
      `INSERT INTO live_sessions (tenant, session_id, owner_sub, label, cwd, state, last_event, started_at, updated_at, project)
       SELECT $1, md5(n::text)::uuid::text, $2, 'example-' || left(md5(n::text), 8), '/home/user/code/example',
              CASE WHEN n % 100 = 0 THEN 'idle' ELSE 'ended' END, 'Stop', n, n, 'owner/example'
         FROM generate_series(1, $3::int) n`, [TENANT, OWNER, SESSIONS]);
    await client.query('VACUUM ANALYZE live_sessions');
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.authorSub = OWNER; runWithTenant(TENANT, () => next()); });
    app.use('/api/live-sessions', router);
  }, 120_000);

  afterAll(async () => {
    if (pool) await clean();
    await client?.end();
    await closePgPools();
    if (saved === undefined) delete process.env.CHAT_RECALL_STORAGE;
    else process.env.CHAT_RECALL_STORAGE = saved;
  });

  /** The reads of live_sessions that `fn` sends. */
  async function reads(fn: () => Promise<unknown>): Promise<Statement[]> {
    const sent: Statement[] = [];
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
      if (typeof args[0] === 'string' && /^\s*SELECT[\s\S]*live_sessions/.test(args[0])) sent.push({ sql: args[0], params: args[1] });
      return (query as any).apply(this, args);
    } as typeof query;
    try { await fn(); } finally { pg.Client.prototype.query = query; }
    return sent;
  }

  async function blocks({ sql, params }: Statement): Promise<number> {
    const { rows } = await tenantQuery(pool, TENANT, `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
    const plan = rows[0]['QUERY PLAN'][0].Plan;
    return plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];
  }

  test('the row policy applies to the role', async () => {
    expect((await client.query('SELECT 1 FROM live_sessions WHERE tenant=$1 LIMIT 1', [TENANT])).rowCount).toBe(0);
  });

  test(`each read of a new session takes fewer than ${MAX_BLOCKS} blocks`, async () => {
    const sessionId = '33333333-0000-4000-8000-000000000001';
    const sent = await reads(async () => {
      const r = await event({ sessionId, event: 'SessionStart', cwd: '/home/user/code/example', project: 'owner/example', take: true });
      expect(r.status).toBe(200);
      expect(r.body.session.label).toBe('example-33333333');
    });
    // The stored session, the holder of the name, and the session after its write.
    expect(sent).toHaveLength(3);
    for (const s of sent) expect(await blocks(s), s.sql).toBeLessThan(MAX_BLOCKS);
  });

  test(`an address that matches no session takes fewer than ${MAX_BLOCKS} blocks for each read`, async () => {
    const sent = await reads(async () => {
      expect((await request(app).get('/api/live-sessions/no-such-session')).status).toBe(404);
    });
    expect(sent).toHaveLength(3);
    for (const s of sent) expect(await blocks(s), s.sql).toBeLessThan(MAX_BLOCKS);
  });

  test('the name of a running session is taken, and the name of an ended one is free', async () => {
    const { rows } = await tenantQuery(pool, TENANT,
      `SELECT DISTINCT ON (state) state, label FROM live_sessions WHERE tenant=$1 AND started_at BETWEEN 1 AND $2 ORDER BY state`, [TENANT, SESSIONS]);
    const labelOf = (state: string) => rows.find((r: { state: string }) => r.state === state).label as string;
    const register = (sessionId: string, label: string) => request(app).post('/api/live-sessions/register').send({ sessionId, label });
    expect((await register('33333333-0000-4000-8000-000000000002', labelOf('idle'))).status).toBe(409);
    expect((await register('33333333-0000-4000-8000-000000000003', labelOf('ended'))).status).toBe(200);
  });
});
