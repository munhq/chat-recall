import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { REDIS_PAUSE_MS, RedisStore } from './rate-limit-store.js';

describe('RedisStore', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  test('gives the tokens of Redis and the wait of a refused request', async () => {
    const s = new RedisStore({ eval: async () => [0, '1.5'] });
    expect(await s.consume('k', 4, 10, 0.5)).toEqual({ allowed: false, remaining: 1.5, retryAfterMs: 5000 });
  });

  test('with no answer from Redis the process counts, and asks Redis again after the pause', async () => {
    let calls = 0;
    let down = true;
    const s = new RedisStore({ eval: async () => { calls++; if (down) throw new Error('down'); return [1, '9']; } });
    expect((await s.consume('k', 1, 2, 0.001)).allowed).toBe(true);
    expect((await s.consume('k', 1, 2, 0.001)).allowed).toBe(true);
    expect((await s.consume('k', 1, 2, 0.001)).allowed).toBe(false);
    expect(calls).toBe(1);
    down = false;
    vi.setSystemTime(1_000_000 + REDIS_PAUSE_MS);
    expect(await s.consume('k', 1, 10, 1)).toEqual({ allowed: true, remaining: 9, retryAfterMs: 0 });
    expect(calls).toBe(2);
  });
});
