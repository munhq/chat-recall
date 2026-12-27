/**
 * The Lua scripts against a real Redis. Set TEST_REDIS_URL to run them; the job
 * `server-tests` of .github/workflows/ci.yml does. Each run uses its own keys.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { countInWindow, RedisLeases, takeTokens } from './shared-counters.js';

const url = process.env.TEST_REDIS_URL;
const run = randomUUID();

describe.skipIf(!url)('the shared counters in Redis', () => {
  let redis: Redis;
  beforeAll(() => { redis = new Redis(url!); });
  afterAll(async () => {
    const keys = await redis.keys(`cr:*${run}*`);
    if (keys.length) await redis.del(...keys);
    await redis.quit();
  });

  test('a bucket gives its tokens, refuses, fills again and expires', async () => {
    const key = `${run}:bucket`;
    expect(await takeTokens(redis, key, 10, 1, 7, 1_000_000)).toEqual({ allowed: true, tokens: 3 });
    expect(await takeTokens(redis, key, 10, 1, 7, 1_000_500)).toEqual({ allowed: false, tokens: 3.5 });
    expect(await takeTokens(redis, key, 10, 1, 7, 1_004_000)).toEqual({ allowed: true, tokens: 0 });
    // A replica with a slower clock takes no token back and gives none.
    expect(await takeTokens(redis, key, 10, 1, 1, 1_000_000)).toEqual({ allowed: false, tokens: 0 });
    const ttl = await redis.pttl(`cr:rl:${key}`);
    expect(ttl).toBeGreaterThan(9_000);
    expect(ttl).toBeLessThanOrEqual(11_000);
  });

  test('100 requests at the same time take 10 tokens', async () => {
    const now = Date.now();
    const all = await Promise.all(Array.from({ length: 100 }, () => takeTokens(redis, `${run}:race`, 10, 0.001, 1, now)));
    expect(all.filter((r) => r.allowed)).toHaveLength(10);
  });

  test('a window counts to its limit and gives the wait', async () => {
    const key = `${run}:window`;
    expect((await countInWindow(redis, key, 60_000, 2, 1_000_000)).allowed).toBe(true);
    expect((await countInWindow(redis, key, 60_000, 2, 1_001_000)).allowed).toBe(true);
    expect(await countInWindow(redis, key, 60_000, 2, 1_011_000)).toEqual({ allowed: false, retryAfterMs: 50_000 });
    expect((await countInWindow(redis, key, 60_000, 2, 1_061_000)).allowed).toBe(true);
  });

  test('one worker gets a lease, and it ends by a release or by its time', async () => {
    const a = new RedisLeases(redis, run);
    const b = new RedisLeases(redis, run);
    expect((await a.claim('t', ['s1', 's2'], 60_000)).sort()).toEqual(['s1', 's2']);
    expect(await b.claim('t', ['s2', 's3'], 60_000)).toEqual(['s3']);
    expect((await b.held('t')).sort()).toEqual(['s1', 's2', 's3']);
    expect(await b.held('other')).toEqual([]);
    await a.release('t', ['s1', 's2']);
    expect(await b.claim('t', ['s2'], 60_000)).toEqual(['s2']);
    expect(await a.claim('t', ['short'], 30)).toEqual(['short']);
    await new Promise((r) => setTimeout(r, 60));
    expect(await b.claim('t', ['short'], 60_000)).toEqual(['short']);
  });
});
