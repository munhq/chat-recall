/** Who can read the report API, and what a server with no event store answers. */
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn(async () => ({ rows: [] as unknown[] })));
vi.mock('@chat-recall/engine/core/store/pg-pool.js', () => ({ openPgPoolRo: async () => ({ query }) }));

import router from './report.js';

const app = express().use('/api/report/v1', router);
const TOKEN = 't'.repeat(64);
const get = (path: string, token: string | null = TOKEN) => {
  const r = request(app).get(`/api/report/v1${path}`);
  return token === null ? r : r.set('Authorization', `Bearer ${token}`);
};

beforeEach(() => {
  vi.stubEnv('REPORT_TOKEN', TOKEN);
  vi.stubEnv('CLICKHOUSE_URL', '');
});
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

test.each(['/accounts', '/feedback', '/events', '/event-totals'])('%s answers 404 without the token and reads nothing', async (path) => {
  expect((await get(path, null)).status).toBe(404);
  expect((await get(path, 'u'.repeat(64))).status).toBe(404);
  vi.stubEnv('REPORT_TOKEN', '');
  expect((await get(path, '')).status).toBe(404);
  expect(query).not.toHaveBeenCalled();
});

test('the token opens an answer, and no cache keeps it', async () => {
  const r = await get('/feedback?since=2027-01-01T00:00:00Z&limit=7');
  expect([r.status, r.body]).toEqual([200, { rows: [], next: null }]);
  expect(r.headers['cache-control']).toBe('no-store');
  expect((query.mock.calls[0] as unknown[])[1]).toEqual([0, Date.UTC(2027, 0, 1), 8]);
});

test('a server with no event store has no answer for the events', async () => {
  expect((await get('/events')).status).toBe(404);
  expect((await get('/accounts')).status).toBe(200);
});

test('a fault gives 500 and no detail', async () => {
  query.mockRejectedValueOnce(new Error('relation "hidden" does not exist'));
  const r = await get('/accounts');
  expect([r.status, r.body]).toEqual([500, { error: 'the report failed' }]);
});
