/**
 * The daily compare of the kept sums: one pod runs it one time a day, and each pod shows its result.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { closePgPools, ensurePgSchema, openPgPool } from '@chat-recall/engine/core/store/pg-pool.js';
import { dailyTotalsCheck } from './metrics.js';

const PG_URL = process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;

(PG_URL ? describe : describe.skip)('dailyTotalsCheck', () => {
  let pool: Awaited<ReturnType<typeof openPgPool>>;
  let runs = 0;
  const check = (wrong: number) => async () => { runs++; return wrong; };
  const last = (text: string) => pool.query(`UPDATE schema_bootstrap SET totals_checked_at = ${text} WHERE id = 1`);

  beforeAll(async () => {
    await ensurePgSchema(PG_URL!);
    pool = await openPgPool(PG_URL!);
  }, 60_000);
  beforeEach(async () => { runs = 0; await last('NULL'); });
  afterAll(async () => {
    await pool.query('UPDATE schema_bootstrap SET totals_checked_at = NULL, totals_wrong = NULL WHERE id = 1');
    await closePgPools();
  });

  test('pods that ask at the same time run one compare, and a later pod gets its result', async () => {
    await Promise.all([1, 2, 3].map(() => dailyTotalsCheck(pool, check(4))));
    expect(runs).toBe(1);
    expect(await dailyTotalsCheck(pool, check(0))).toBe(4);
    expect(runs).toBe(1);
  });

  test('the next day a pod runs it again', async () => {
    await last(`now() - interval '25 hours'`);
    expect(await dailyTotalsCheck(pool, check(0))).toBe(0);
    expect(runs).toBe(1);
  });

  test('a compare that fails runs again at the next question', async () => {
    await expect(dailyTotalsCheck(pool, async () => { throw new Error('no answer'); })).rejects.toThrow('no answer');
    expect(await dailyTotalsCheck(pool, check(1))).toBe(1);
    expect(runs).toBe(1);
  });
});
