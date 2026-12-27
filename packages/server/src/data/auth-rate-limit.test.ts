import { describe, expect, test } from 'vitest';
import { authRateLimitStorage, LocalWindows } from './auth-rate-limit.js';

const rule = { window: 60, max: 2 };

describe('LocalWindows', () => {
  test('refuses after the limit and permits after the window', () => {
    const w = new LocalWindows();
    expect(w.consume('k', rule, 0).allowed).toBe(true);
    expect(w.consume('k', rule, 1000).allowed).toBe(true);
    expect(w.consume('k', rule, 11_000)).toEqual({ allowed: false, retryAfter: 50 });
    expect(w.consume('other', rule, 11_000).allowed).toBe(true);
    expect(w.consume('k', rule, 61_000)).toEqual({ allowed: true, retryAfter: null });
  });
});

describe('authRateLimitStorage', () => {
  test('gives the answer of Redis, with the wait in seconds', async () => {
    const s = authRateLimitStorage({ eval: async () => [0, 1500] });
    expect(await s.consume('k', rule)).toEqual({ allowed: false, retryAfter: 2 });
  });

  test('with no answer from Redis the process still limits', async () => {
    const s = authRateLimitStorage({ eval: async () => { throw new Error('Command timed out'); } });
    expect((await s.consume('k', rule)).allowed).toBe(true);
    expect((await s.consume('k', rule)).allowed).toBe(true);
    expect((await s.consume('k', rule)).allowed).toBe(false);
  });
});
