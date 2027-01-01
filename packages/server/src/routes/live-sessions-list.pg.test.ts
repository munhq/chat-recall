/**
 * The session list reads only the rows that it needs.
 *
 * On 2027-01-01 the p95 of GET /api/live-sessions/ was 1.43 s over 6 hours (issue #128).
 * The list with stopped sessions took 0.41 and 0.95 s in two slow traces, and the list of
 * the running sessions took 0.10 s in a third trace. The trace with the open asks took
 * 0.09 s in that statement. Each query filtered a column with no index for the filter,
 * or sorted all of the open rows of the owner.
 *
 * The test takes the statements that the route sends, and reads the plan and the blocks
 * of each one from EXPLAIN (ANALYZE, BUFFERS) as the same role.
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
const TENANT = `live_list_${process.pid}`;
const OWNER = 'alice';
const SESSIONS = 10_000;
const MESSAGES = 8_000;
const OPEN_MESSAGES = 4_000;
const MAX_LIVE_BLOCKS = 500;
const MAX_ASK_BLOCKS = 80;
const INDEXES = ['idx_live_sessions_stopped', 'idx_live_sessions_running', 'idx_session_messages_asks'];

type Statement = { sql: string; params: unknown[] };

(PG_URL ? describe : describe.skip)('the session list with 10,000 sessions (postgres)', () => {
  const saved = process.env.CHAT_RECALL_STORAGE;
  let client: pg.Client;
  let pool: Awaited<ReturnType<typeof openPgPool>>;
  let app: express.Express;

  const clean = async () => {
    await tenantQuery(pool, TENANT, 'DELETE FROM session_messages WHERE tenant=$1', [TENANT]);
    await tenantQuery(pool, TENANT, 'DELETE FROM live_sessions WHERE tenant=$1', [TENANT]);
  };

  beforeAll(async () => {
    process.env.CHAT_RECALL_STORAGE = 'postgres';
    await ensurePgSchema(PG_URL!);
    pool = await openPgPool(PG_URL!);
    client = new pg.Client({ connectionString: PG_URL! });
    await client.connect();
    // ensurePgSchema builds the indexes in the background, and that build holds a lock.
    // The call returns at once while the lock is held, so ask until the indexes are there.
    // Without the indexes the wait ends, and the plan and block counts below fail.
    for (let i = 0; i < 100; i++) {
      await buildConcurrentIndexes(client);
      const built = await client.query(
        `SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = ANY($1) AND i.indisvalid`, [INDEXES]);
      if (built.rowCount === INDEXES.length) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    await clean();
    const now = Date.now();
    // 50 sessions stopped within 14 days. Of the other sessions, one in five runs.
    await tenantQuery(pool, TENANT,
      `INSERT INTO live_sessions (tenant, session_id, owner_sub, label, cwd, state, last_event, started_at, updated_at, project, stopped_at)
       SELECT $1, md5(n::text)::uuid::text, $2, 'example-' || left(md5(n::text), 8), '/home/user/code/example',
              CASE WHEN n <= 50 THEN 'ended' WHEN n % 5 = 0 THEN 'idle' ELSE 'ended' END,
              'Stop', $4::bigint - n::bigint * 60000, $4::bigint - n::bigint * 60000, 'owner/example',
              CASE WHEN n <= 50 THEN $4::bigint - n::bigint * 60000 ELSE NULL END
         FROM generate_series(1, $3::int) n`, [TENANT, OWNER, SESSIONS, now]);
    // 4,000 open asks and blocked messages, and 4,000 rows that are not open.
    await tenantQuery(pool, TENANT,
      `INSERT INTO session_messages (tenant, id, owner_sub, from_session, to_session, body, created_at, kind, answered_at)
       SELECT $1, 'm_' || md5(n::text), $2, 'ask-from', 'ask-target-' || n, 'ask body',
              $4::bigint - n::bigint * 1000,
              CASE WHEN n <= $3::int THEN (CASE WHEN n % 2 = 0 THEN 'ask' ELSE 'blocked' END) ELSE 'ask' END,
              CASE WHEN n <= $3::int THEN NULL ELSE $4::bigint - n::bigint * 1000 END
         FROM generate_series(1, $5::int) n`, [TENANT, OWNER, OPEN_MESSAGES, now, MESSAGES]);
    await client.query('VACUUM ANALYZE live_sessions');
    await client.query('VACUUM ANALYZE session_messages');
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

  /** The statements that `fn` sends and match `match`. */
  async function statements<T>(fn: () => Promise<T>, match: (sql: string) => boolean): Promise<{ result: T; sent: Statement[] }> {
    const sent: Statement[] = [];
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
      if (typeof args[0] === 'string' && match(args[0])) sent.push({ sql: args[0], params: args[1] });
      return (query as any).apply(this, args);
    } as typeof query;
    try {
      return { result: await fn(), sent };
    } finally {
      pg.Client.prototype.query = query;
    }
  }

  async function planOf({ sql, params }: Statement): Promise<{ blocks: number; indexes: string[] }> {
    const { rows } = await tenantQuery(pool, TENANT, `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
    const plan = rows[0]['QUERY PLAN'][0].Plan;
    const indexes: string[] = [];
    const walk = (node: any) => {
      if (node?.['Index Name']) indexes.push(node['Index Name']);
      for (const child of node?.Plans ?? []) walk(child);
    };
    walk(plan);
    return { blocks: plan['Shared Hit Blocks'] + plan['Shared Read Blocks'], indexes };
  }

  const isLiveRead = (sql: string) => /^\s*SELECT[\s\S]*FROM live_sessions/.test(sql);
  const isAskRead = (sql: string) => /FROM session_messages[\s\S]*kind IN \('ask',\s*'blocked'\)/.test(sql);

  test(`the stopped session list uses its index and takes fewer than ${MAX_LIVE_BLOCKS} blocks`, async () => {
    const { result, sent } = await statements(
      () => request(app).get('/api/live-sessions?stopped=true&limit=200'),
      (sql) => isLiveRead(sql) && /s\.stopped_at >=/.test(sql));
    expect(result.status).toBe(200);
    expect(result.body.sessions).toHaveLength(50);
    expect(sent).toHaveLength(1);
    const plan = await planOf(sent[0]);
    expect(plan.indexes).toContain('idx_live_sessions_stopped');
    expect(plan.blocks, sent[0].sql).toBeLessThan(MAX_LIVE_BLOCKS);
  });

  test(`the running session list uses its index and takes fewer than ${MAX_LIVE_BLOCKS} blocks`, async () => {
    const { result, sent } = await statements(
      () => request(app).get('/api/live-sessions?limit=200'),
      (sql) => isLiveRead(sql) && /s\.state <> 'ended'/.test(sql));
    expect(result.status).toBe(200);
    expect(result.body.sessions).toHaveLength(200);
    expect(sent).toHaveLength(1);
    const plan = await planOf(sent[0]);
    expect(plan.indexes).toContain('idx_live_sessions_running');
    expect(plan.blocks, sent[0].sql).toBeLessThan(MAX_LIVE_BLOCKS);
  });

  test(`the open asks list uses its index and takes fewer than ${MAX_ASK_BLOCKS} blocks`, async () => {
    const { result, sent } = await statements(
      () => request(app).get('/api/live-sessions/asks'),
      isAskRead);
    expect(result.status).toBe(200);
    expect(result.body.asks).toHaveLength(200);
    expect(sent).toHaveLength(1);
    const plan = await planOf(sent[0]);
    expect(plan.indexes).toContain('idx_session_messages_asks');
    expect(plan.blocks, sent[0].sql).toBeLessThan(MAX_ASK_BLOCKS);
  });
});
