import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import express from 'express';
import { countQuery, queryBudgetMetrics, resetQueryBudgetMetrics } from '@munhq/data-kit/budget';
import { setupExpress } from '@munhq/data-kit/express';
import { DATA_RULES, job, jobSteps } from './rules.js';
import { ruleFaults } from '../../../../test/request-budget/rules.mjs';

afterEach(() => resetQueryBudgetMetrics());

/** The number of the first query that a request to `path` cannot send. */
async function refusedAt(path: string): Promise<number> {
  const app = express();
  // With NODE_ENV=test the call throws when a limit over its default has no reason.
  setupExpress(app, DATA_RULES);
  const router = express.Router();
  router.get('/', (_req, res) => {
    let n = 1;
    while (n < 100 && !countQuery(`SELECT a${n} FROM t`)) n += 1;
    res.json(n);
  });
  app.use(path, router);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((done) => server.once('listening', done));
    return await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`)).json() as number;
  } finally {
    server.close();
  }
}

describe('the data rules of the server', () => {
  test('a route has the default limit of 10 queries, and a named route has its own', async () => {
    expect(await refusedAt('/api/plain')).toBe(11);
    expect(await refusedAt('/api/search')).toBe(DATA_RULES.routes!['/api/search'].limit! + 1);
  });

  test('each limit over a default names its issue, and only a route that waits has no limit', () => {
    const routes = Object.entries(DATA_RULES.routes!);
    const waits = routes.filter(([, limits]) => limits.limit === Infinity).map(([route]) => route);
    expect(waits.sort()).toEqual(['/api/live-sessions/wait', '/api/status/stream']);
    expect(routes.filter(([route, limits]) => !waits.includes(route) && !/#\d+/.test(limits.reason ?? ''))).toEqual([]);
  });

  test('a query with no request fails, and a job and each step of its generator can query', async () => {
    expect(countQuery('SELECT 1')).toBeInstanceOf(Error);
    expect(await job('nightly', async () => countQuery('SELECT 1'))).toBeUndefined();
    async function* steps() { yield countQuery('SELECT 1'); yield countQuery('SELECT 2'); }
    const seen: unknown[] = [];
    for await (const refused of jobSteps('nightly', steps())) seen.push(refused);
    expect(seen).toEqual([undefined, undefined]);
    expect(queryBudgetMetrics()).toContain('data_kit_request_queries_count{service="chat-recall",route="job:nightly"}');
  });
});

describe('the check of the log', () => {
  const broken = (rules: string[]) => JSON.stringify({ msg: 'data rule broken', route: '/api/items', queries: 12, rows: 4, broken: rules });

  test('it names a broken rule one time, and a query outside a request', () => {
    const log = ['no json', broken(['queries']), broken(['queries', 'database-time']), JSON.stringify({ msg: 'query outside a request', statement: 'SELECT ?' })].join('\n');
    expect(ruleFaults(log)).toEqual([
      'FAIL /api/items broke the data rule queries: 12 queries, 4 rows',
      'FAIL a query ran outside a request, a job or a migration: SELECT ?',
    ]);
  });

  test('the time of the database is no fault', () => {
    expect(ruleFaults(broken(['database-time']))).toEqual([]);
  });
});
