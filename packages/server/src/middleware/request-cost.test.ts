import { beforeEach, describe, expect, test } from 'vitest';
import { __clearCostSamples, queryCostSummary, recordCost, recordPool } from './request-cost.js';
import { registry } from '../metrics/registry.js';

const NOW = 10_000_000;
const cost = (o: Partial<Parameters<typeof recordCost>[0]> = {}) =>
  recordCost({ at: NOW - 10_000, tenant: 'acme', rlClass: 'read-heavy', wallMs: 10, dbMs: 4, dbQueries: 2, ...o });

describe('queryCostSummary', () => {
  beforeEach(() => __clearCostSamples());

  test('gives the percentiles of percentile_cont, the means and the rate since the oldest sample', () => {
    for (const wallMs of [40, 10, 30, 20]) cost({ wallMs, dbMs: wallMs / 10 });
    const s = queryCostSummary(60, NOW);
    expect(s.since).toBe(NOW - 10_000);
    expect(s.byClass).toHaveLength(1);
    expect(s.byClass[0]).toMatchObject({ rl_class: 'read-heavy', n: 4, rps: 0.4, p50: 25, avg_db_ms: 2.5, avg_queries: 2 });
    expect(s.byClass[0].p95).toBeCloseTo(38.5);
  });

  test('leaves out the samples before the window, and puts the busiest tenant first', () => {
    cost({ at: NOW - 61_000, tenant: 'old' });
    cost({ tenant: 'beta' });
    cost(); cost();
    recordPool({ at: NOW - 61_000, total: 9, idle: 0, waiting: 9 });
    recordPool({ at: NOW - 5_000, total: 5, idle: 1, waiting: 3 });
    const s = queryCostSummary(1, NOW);
    expect(s.topTenants.map((t) => [t.tenant, t.n])).toEqual([['acme', 2], ['beta', 1]]);
    expect(s.pool).toEqual({ total: 5, idle: 1, waiting: 3, max_waiting_window: 3 });
  });

  test('has no sample to report on a new process', () => {
    expect(queryCostSummary(60, NOW)).toMatchObject({ since: null, byClass: [], topTenants: [] });
  });

  test('keeps the newest 20,000 samples', () => {
    for (let i = 0; i < 20_005; i++) cost({ at: NOW - 30_000 + i });
    const s = queryCostSummary(60, NOW);
    expect(s.byClass[0].n).toBe(20_000);
    expect(s.since).toBe(NOW - 30_000 + 5);
  });

  test('Prometheus gets each class, and no tenant', async () => {
    cost({ rlClass: 'ingest' });
    const text = await registry.metrics();
    expect(text).toMatch(/chatrecall_request_cost_seconds_count\{rl_class="ingest"\} 1/);
    expect(text).not.toContain('acme');
  });
});
