/** #95: a slow search logs the steps of its plan, with no word of the question. */
import { describe, expect, test } from 'vitest';
import { planSteps, slowPlan } from './slow-plan.js';

const plan = {
  'Node Type': 'Limit', 'Actual Rows': 100, 'Actual Loops': 1, 'Actual Total Time': 812.4, 'Shared Hit Blocks': 9000, 'Shared Read Blocks': 40,
  Plans: [{
    'Node Type': 'Bitmap Heap Scan', 'Actual Rows': 1500, 'Actual Loops': 2, 'Actual Total Time': 300.2, 'Rows Removed by Filter': 12, 'Shared Hit Blocks': 9000, 'Shared Read Blocks': 40,
    'Shared I/O Read Time': 7.6, 'Recheck Cond': "(tsv @@ '''private'':*'::tsquery)",
    Plans: [{ 'Node Type': 'Bitmap Index Scan', 'Index Name': 'idx_chunks_tenant_tsv_time', 'Actual Rows': 0, 'Actual Loops': 1, 'Actual Total Time': 250, 'Index Cond': "(tsv @@ '''private'':*'::tsquery)" }],
  }],
};

describe('the plan of a slow search', () => {
  test('each step has its kind and its numbers, and no condition', () => {
    const steps = planSteps(plan);
    expect(steps).toEqual([
      '0 Limit: ms=812 rows=100 hit=9000 read=40',
      '1 Bitmap Heap Scan: ms=600 rows=3000 loops=2 filtered=12 hit=9000 read=40 read_ms=8',
      '2 Bitmap Index Scan idx_chunks_tenant_tsv_time: ms=250 rows=0',
    ]);
    expect(steps.join()).not.toContain('private');
  });

  test('a fast statement has no plan, and a slow one has one each minute', async () => {
    let asked = 0;
    const explain = async (prefix: string) => {
      asked++;
      expect(prefix).toBe('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ');
      return [{ 'QUERY PLAN': [{ Plan: plan }] }];
    };
    expect(await slowPlan(499, explain, 0)).toBeUndefined();
    expect(await slowPlan(500, explain, 0)).toHaveLength(3);
    expect(await slowPlan(900, explain, 59_999)).toBeUndefined();
    expect(await slowPlan(900, explain, 60_000)).toHaveLength(3);
    expect(asked).toBe(2);
  });
});
