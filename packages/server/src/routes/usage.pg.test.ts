/**
 * The token usage of a device, from its report to the page, on Postgres as a role
 * that row-level security applies to. It uses DATABASE_URL. With none, it starts a
 * PostgreSQL of its own on Linux x64.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { closePgPools, ensurePgSchema } from '@chat-recall/engine/core/store/pg-pool.js';
import { runWithAuthor } from '@chat-recall/engine/core/store/tenant-context.js';
import { pgTestUrl } from '@chat-recall/engine/test-support/pg-urls.js';
import { canEmbedPostgres, embeddedPostgres } from '../../../../test/embedded-postgres.js';
import { describeSessions, packDay, parseUsageUpload, readBuckets, unpackDay, writeUsage } from '../data/token-usage.js';
import { largestSessions, periodStarter, summarise } from './usage.js';

const GIVEN = pgTestUrl();
const TENANT = `usage_${process.pid}`;
const HOUR = Date.parse('2026-12-29T23:00:00Z');
const bucket = (over: object = {}) => ({
  hour: HOUR, accountId: 'src_aaaaaaaaaaaa', account: 'claude-work', tool: 'claude', session: 's1', origin: 'person', provider: 'anthropic', model: 'claude-opus-5-6',
  replies: 1, input: 1_000_000, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, ...over,
});
const upload = (buckets: object[], version = 1) => parseUsageUpload({ version, buckets })!;

test('a report with a part that is not valid is refused whole', () => {
  expect(parseUsageUpload({ version: 1, buckets: [bucket()] })).not.toBeNull();
  for (const bad of [{ hour: HOUR + 1 }, { input: -1 }, { output: 1.5 }, { model: 7 }, { tool: '' }, { origin: 'other' }, { account: 'x'.repeat(201) }]) {
    expect(parseUsageUpload({ version: 1, buckets: [bucket(bad)] })).toBeNull();
  }
  expect(parseUsageUpload({ version: 1, buckets: [bucket(), bucket()] })).toBeNull();
  expect(parseUsageUpload({ buckets: [] })).toBeNull();
});

test('a filter keeps the other rows of its own breakdown', () => {
  const row = { hour: HOUR, session: 's1', device: 'laptop', tool: 'claude' as const, accountId: 'a', account: 'claude', origin: 'person' as const, provider: 'anthropic', model: 'claude-opus-5-6',
    replies: 1, input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
  const s = summarise([row, { ...row, model: 'unknown-model', input: 50 }], { model: 'claude-opus-5-6' }, (hour) => hour);
  expect(s.totals).toMatchObject({ input: 1_000_000, costUsd: 4, unpricedTokens: 0 });
  expect(s.breakdown.model.map((g) => g.id)).toEqual(['claude-opus-5-6', 'unknown-model']);
  expect(s.breakdown.device).toHaveLength(1);
});

test('a packed day gives the same buckets back', () => {
  const day = Date.parse('2026-12-29T00:00:00Z');
  const list = [{ ...upload([bucket()]).buckets[0], version: 1 }, { ...upload([bucket({ session: 's2', origin: '', output: 9 })]).buckets[0], version: 2 }];
  expect(unpackDay(day, packDay(day, list))).toEqual(list);
});

test('a period starts on the clock of the time zone', () => {
  const start = (by: 'hour' | 'day' | 'week', zone: string, at: string) => new Date(periodStarter(by, zone)(Date.parse(at))).toISOString();
  expect(start('day', 'UTC', '2026-12-29T23:00:00Z')).toBe('2026-12-29T00:00:00.000Z');
  expect(start('day', 'Europe/Paris', '2026-12-29T23:00:00Z')).toBe('2026-12-29T23:00:00.000Z');
  expect(start('hour', 'Asia/Kolkata', '2026-12-29T23:00:00Z')).toBe('2026-12-29T22:30:00.000Z');
  // 2026-12-28 is a Monday.
  expect(start('week', 'UTC', '2026-12-28T00:00:00Z')).toBe('2026-12-28T00:00:00.000Z');
  expect(start('week', 'UTC', '2026-12-27T23:00:00Z')).toBe('2026-12-21T00:00:00.000Z');
  // The clock of Paris moves at 01:00 UTC on 2026-03-29 and on 2026-10-25.
  expect(start('day', 'Europe/Paris', '2026-03-29T12:00:00Z')).toBe('2026-03-28T23:00:00.000Z');
  expect(start('day', 'Europe/Paris', '2026-03-30T12:00:00Z')).toBe('2026-03-29T22:00:00.000Z');
  expect(start('day', 'Europe/Paris', '2026-10-25T12:00:00Z')).toBe('2026-10-24T22:00:00.000Z');
  expect(start('week', 'Europe/Paris', '2026-10-30T12:00:00Z')).toBe('2026-10-25T23:00:00.000Z');
});

test('the largest sessions come first, with the subagents of a session apart', () => {
  const rows = upload([
    bucket({ input: 10 }), bucket({ input: 900, origin: 'subagent' }),
    bucket({ input: 50, origin: 'subagent', model: 'claude-haiku-5-5' }), bucket({ input: 500, session: 's2' }), bucket({ input: 9_000, session: '' }),
  ]).buckets.map((b) => ({ ...b, device: 'laptop' }));
  expect(largestSessions(rows, {}, 2).map((s) => [s.session, s.origin, s.input, s.synced])).toEqual([['s1', 'subagent', 950, false], ['s2', 'person', 500, false]]);
  expect(largestSessions(rows, { origin: 'person', account: 'claude:src_aaaaaaaaaaaa' }).map((s) => s.session)).toEqual(['s2', 's1']);
});

(GIVEN || canEmbedPostgres ? describe : describe.skip)('token_usage (postgres)', () => {
  const savedUrl = process.env.DATABASE_URL;
  let own: { url: string; stop: () => Promise<void> } | undefined;
  const as = <T>(sub: string | null, fn: () => Promise<T>) => runWithAuthor({ sub, device: null }, fn);
  const read = (sub: string | null, tenant = TENANT) => as(sub, () => readBuckets(tenant, HOUR - 86_400_000, HOUR + 86_400_000));
  const write = (sub: string, up: ReturnType<typeof upload>, deviceId = 'laptop') =>
    as(sub, () => writeUsage(TENANT, { deviceId, authorSub: sub }, up));

  beforeAll(async () => {
    if (!GIVEN) own = await embeddedPostgres();
    process.env.DATABASE_URL = GIVEN ?? own!.url;
    await ensurePgSchema(process.env.DATABASE_URL);
  }, 120_000);
  afterAll(async () => {
    await closePgPools();
    await own?.stop();
    if (savedUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedUrl;
  });

  test('the same report two times gives the same totals', async () => {
    await write('u1', upload([bucket()]));
    await write('u1', upload([bucket()]));
    expect(await read('u1')).toMatchObject([{ replies: 1, input: 1_000_000, output: 100, account: 'claude-work', device: 'laptop' }]);
  });

  test('a lower value replaces an hour only from a newer version of the counter', async () => {
    await write('u1', upload([bucket({ input: 5 })]));
    expect((await read('u1'))[0].input).toBe(1_000_000);
    await write('u1', upload([bucket({ input: 5 })], 2));
    expect((await read('u1'))[0].input).toBe(5);
  });

  test('a report keeps the other hours of the day, and a range takes its own hours only', async () => {
    const at = HOUR - 40 * 86_400_000;
    await write('u1', upload([bucket({ hour: at, input: 10 })]));
    await write('u1', upload([bucket({ hour: at - 3_600_000, input: 20 }), bucket({ hour: at + 3_600_000, input: 30 })]));
    const hours = async (from: number, to: number) => (await as('u1', () => readBuckets(TENANT, from, to))).map((b) => b.input);
    expect(await hours(at - 3_600_000, at + 7_200_000)).toEqual([10, 20, 30]);
    expect(await hours(at, at + 3_600_000)).toEqual([10]);
  });

  test('two reports of one device at the same time both stay', async () => {
    const at = HOUR - 50 * 86_400_000;
    await Promise.all(Array.from({ length: 8 }, (_, i) => write('u1', upload([bucket({ hour: at, session: `p${i}` })]))));
    expect(await as('u1', () => readBuckets(TENANT, at, at + 1))).toHaveLength(8);
  });

  test('a session that the server does not have gets no title', async () => {
    expect((await as('u1', () => describeSessions(TENANT, ['s1']))).size).toBe(0);
  });

  test('a member and another workspace do not see the rows', async () => {
    await write('u2', upload([bucket({ output: 7 })]), 'desktop');
    expect((await read('u2')).map((r) => r.device)).toEqual(['desktop']);
    expect(await read('u1', `${TENANT}_other`)).toEqual([]);
  });
});
