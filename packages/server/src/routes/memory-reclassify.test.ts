/**
 * POST /api/memory/reclassify starts the sweep and answers before its end.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { runWithTenant } from '@chat-recall/engine/core/store/tenant-context.js';

const state = vi.hoisted(() => ({
  sweeps: [] as Array<{ end: (r: { scanned: number; updated: number }) => void; fail: (e: Error) => void }>,
  closed: 0,
  supported: true,
}));

vi.mock('../imports.js', async (original) => ({
  ...(await original<object>()),
  createStore: async () => ({
    ...(state.supported && {
      reclassifyChunks: () => new Promise((end, fail) => { state.sweeps.push({ end, fail }); }),
    }),
    close: async () => { state.closed++; },
  }),
}));

const { default: memoryRouter } = await import('./memory.js');

/** Each test has a tenant of its own, because a sweep and its result belong to a tenant. */
let tenant = 0;
const app = () => {
  const a = express();
  a.use((req, _res, next) => runWithTenant(String(req.headers['x-tenant'] ?? `t${tenant}`), async () => next()));
  a.use('/api/memory', memoryRouter);
  return a;
};
const start = (name?: string) => {
  const call = request(app()).post('/api/memory/reclassify');
  return name ? call.set('x-tenant', name) : call;
};

describe('POST /api/memory/reclassify', () => {
  beforeEach(() => { tenant++; state.sweeps = []; state.closed = 0; state.supported = true; });

  test('answers 202 while the sweep runs, and starts one sweep for a tenant', async () => {
    const first = await start();
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({ running: true, last: null });
    expect(state.closed).toBe(0);
    expect((await start()).status).toBe(202);
    expect(state.sweeps).toHaveLength(1);
    await start('another');
    expect(state.sweeps).toHaveLength(2);
    state.sweeps.forEach((s) => s.end({ scanned: 0, updated: 0 }));
  });

  test('closes the store at the end, and gives the result to the next request', async () => {
    await start();
    state.sweeps[0].end({ scanned: 40, updated: 3 });
    await vi.waitFor(() => expect(state.closed).toBe(1));
    const next = await start();
    expect(next.body.last).toMatchObject({ scanned: 40, updated: 3 });
    expect(state.sweeps).toHaveLength(2);
    state.sweeps[1].end({ scanned: 40, updated: 0 });
  });

  test('a sweep that fails closes the store, and the next request starts a new one', async () => {
    await start();
    state.sweeps[0].fail(new Error('the database is away'));
    await vi.waitFor(() => expect(state.closed).toBe(1));
    expect((await start()).body.last).toBeNull();
    expect(state.sweeps).toHaveLength(2);
    state.sweeps[1].end({ scanned: 0, updated: 0 });
  });

  test('a store with no sweep answers 501', async () => {
    state.supported = false;
    expect((await start()).status).toBe(501);
    expect(state.closed).toBe(1);
  });
});
