/**
 * The count of the pending summaries of /metrics reads the index of the pending sessions.
 * A predicate that differs from the one of the index reads every session of the tenant.
 *
 * Gated on DATABASE_URL.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { ensurePgSchema, openPgPool, tenantQuery, tenantTx } from '@chat-recall/engine/core/store/pg-pool.js';
import { PENDING_SUMMARIES_SQL } from './metrics.js';

const PG_URL = process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;
const TENANT = `backlog_query_${process.pid}`;

(PG_URL ? describe : describe.skip)('the count of the pending summaries', () => {
  let pool: any;
  const clean = async () => {
    await tenantQuery(pool, TENANT, 'DELETE FROM session_metadata WHERE tenant = $1', [TENANT]);
    await tenantQuery(pool, TENANT, 'DELETE FROM memory_metadata WHERE tenant = $1', [TENANT]);
  };

  beforeAll(async () => {
    await ensurePgSchema(PG_URL!);
    pool = await openPgPool();
    await clean();
    // 2,000 sessions: every 500th has no summary.
    await tenantQuery(pool, TENANT, `
      INSERT INTO session_metadata (tenant, session_id, summary, mtime)
      SELECT $1, 's' || n, CASE WHEN n % 500 = 0 THEN '' ELSE 'done' END, n FROM generate_series(1, 2000) n`, [TENANT]);
  }, 30000);

  afterAll(async () => { if (pool) await clean(); });

  test('counts the sessions with no summary', async () => {
    const row = (await tenantQuery(pool, TENANT, PENDING_SUMMARIES_SQL, [TENANT, 4])).rows[0];
    expect(Number(row.pending_summaries)).toBe(4);
    expect(Number(row.pending_real_summaries)).toBe(0);
  });

  test('reads the index of the pending sessions for both counts', async () => {
    const plan: string = await tenantTx(pool, TENANT, async (client: any) => {
      await client.query('SET LOCAL enable_seqscan = off');
      const { rows } = await client.query(`EXPLAIN ${PENDING_SUMMARIES_SQL}`, [TENANT, 4]);
      return rows.map((r: Record<string, string>) => r['QUERY PLAN']).join('\n');
    });
    expect(plan.match(/idx_session_metadata_pending/g)?.length, plan).toBeGreaterThanOrEqual(2);
  });
});
