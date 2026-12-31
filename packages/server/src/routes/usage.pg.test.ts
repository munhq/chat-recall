/**
 * The token usage of a device, from its report to the page, on Postgres as a role
 * that row-level security applies to. It uses DATABASE_URL. With none, it starts a
 * PostgreSQL of its own on Linux x64.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { closePgPools, ensurePgSchema, openPgPool, tenantQuery } from '@chat-recall/engine/core/store/pg-pool.js';
import { runWithAuthor } from '@chat-recall/engine/core/store/tenant-context.js';
import { pgTestUrl } from '@chat-recall/engine/test-support/pg-urls.js';
import { canEmbedPostgres, embeddedPostgres } from '../../../../test/embedded-postgres.js';
import { describeSessions, fillProjects, packDay, parseUsageUpload, projectsOfSessions, readBuckets, unpackDay, writeUsage } from '../data/token-usage.js';
import { periodStarter, readQuery, summarise, tasksOf } from './usage.js';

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
  const row = { hour: HOUR, project: 'example-app', session: 's1', device: 'laptop', tool: 'claude' as const, accountId: 'a', account: 'claude', origin: 'person' as const, provider: 'anthropic', model: 'claude-opus-5-6',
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
  const start = (by: 'hour' | 'day' | 'week' | 'month', zone: string, at: string) => new Date(periodStarter(by, zone)(Date.parse(at))).toISOString();
  expect(start('day', 'UTC', '2026-12-29T23:00:00Z')).toBe('2026-12-29T00:00:00.000Z');
  expect(start('day', 'Europe/Paris', '2026-12-29T23:00:00Z')).toBe('2026-12-29T23:00:00.000Z');
  expect(start('hour', 'Asia/Kolkata', '2026-12-29T23:00:00Z')).toBe('2026-12-29T22:30:00.000Z');
  // 2026-12-28 is a Monday.
  expect(start('week', 'UTC', '2026-12-28T00:00:00Z')).toBe('2026-12-28T00:00:00.000Z');
  expect(start('week', 'UTC', '2026-12-27T23:00:00Z')).toBe('2026-12-21T00:00:00.000Z');
  expect(start('month', 'Europe/Paris', '2026-07-31T23:00:00Z')).toBe('2026-07-31T22:00:00.000Z');
  // The clock of Paris moves at 01:00 UTC on 2026-03-29 and on 2026-10-25.
  expect(start('day', 'Europe/Paris', '2026-03-29T12:00:00Z')).toBe('2026-03-28T23:00:00.000Z');
  expect(start('day', 'Europe/Paris', '2026-03-30T12:00:00Z')).toBe('2026-03-29T22:00:00.000Z');
  expect(start('day', 'Europe/Paris', '2026-10-25T12:00:00Z')).toBe('2026-10-24T22:00:00.000Z');
  expect(start('week', 'Europe/Paris', '2026-10-30T12:00:00Z')).toBe('2026-10-25T23:00:00.000Z');
});

const known = new Map([['s1', { title: 'Move the billing worker', project: 'example-app' }]]);
const rowsOf = (...list: object[]) => upload(list.map((o) => bucket(o))).buckets.map((b) => ({ ...b, device: 'laptop', project: b.session === 's1' ? 'example-app' : '' }));

test('a task holds the subagents of its session, and the largest comes first', () => {
  const rows = rowsOf({ input: 10 }, { input: 900, origin: 'subagent' }, { input: 50, origin: 'subagent', model: 'claude-haiku-5-5' }, { input: 500, session: 's2' }, { input: 9_000, session: '' });
  const all = tasksOf(rows, {}, known);
  expect(all.total).toBe(2);
  expect(all.tasks.map((t) => [t.session, t.input, t.synced, t.project])).toEqual([['s1', 960, true, 'example-app'], ['s2', 500, false, '']]);
  expect(all.tasks[0].origins).toEqual([{ name: 'subagent', tokens: 1150 }, { name: 'person', tokens: 110 }]);
  expect(tasksOf(rows, { origin: 'person' }, known).tasks.map((t) => t.session)).toEqual(['s2', 's1']);
  expect(tasksOf(rows, {}, known, 'BILLING example').tasks.map((t) => t.session)).toEqual(['s1']);
  expect(tasksOf(rows, {}, known, '', 1)).toMatchObject({ total: 2, tasks: [{ session: 's1' }] });
});

test('a focus keeps the periods of the range and counts one period', () => {
  const rows = rowsOf({ output: 0, input: 100 }, { output: 0, input: 40, hour: HOUR - 86_400_000, session: 's2' });
  const s = summarise(rows, {}, periodStarter('day', 'UTC'), { focus: Date.parse('2026-12-29T00:00:00Z') });
  expect(s.periods.map((p) => p.input)).toEqual([40, 100]);
  expect(s.totals).toMatchObject({ input: 100, sessions: 1, activeHours: 1 });
  expect(s.before).toBeNull();
  expect(s.series['claude:src_aaaaaaaaaaaa'].map((p) => p.tokens)).toEqual([40, 100]);
  expect(s.breakdown.project.map((g) => [g.id, g.before])).toEqual([['example-app', null]]);
});

test('the time before gives the comparison, the hour and the length of the conversation', () => {
  const rows = rowsOf({ output: 0, input: 100_000 }, { output: 0, input: 400_000, session: 's2' });
  const s = summarise(rows, {}, periodStarter('day', 'UTC'), { earlier: rowsOf({ output: 0, input: 25, hour: HOUR - 5 * 86_400_000 }) });
  expect(s.before).toMatchObject({ input: 25 });
  expect(s.breakdown.project.map((g) => [g.id, g.before])).toEqual([['', 0], ['example-app', 25]]);
  expect(s.busiestHour).toEqual({ at: HOUR, sessions: 2 });
  // 2026-12-29 is a Tuesday.
  expect(s.weekHours).toEqual([{ day: 1, hour: 23, tokens: 500_000, sessions: 2 }]);
  expect(s.readSizes.map((x) => x.tokens)).toEqual([0, 100_000, 0, 400_000]);
});

test('a query with a part that is not valid is refused', () => {
  expect(readQuery({}, 1e12)).toMatchObject({ by: 'day', split: 'account', focus: null, filters: {} });
  for (const bad of [{ by: 'year' }, { from: '5', to: '4' }, { tz: 'Nowhere/None' }, { split: 'title' }, { focus: 'x' }, { by: 'hour', from: '1', to: '9000000000' }]) {
    expect(typeof readQuery(bad, 1e12)).toBe('string');
  }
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

  test('each session has its project, and one with no project has its folder', async () => {
    const row = (id: string, author: string, project: string) => as(author, async () => tenantQuery(await openPgPool(), TENANT,
      `INSERT INTO memory_metadata (tenant, id, source_type, title, project_id, project_path, author_sub, indexed_at) VALUES ($1, $2, 'session', 'A title', $3, '/home/user/code/example', $4, 1)`,
      [TENANT, id, project, author]));
    await row('p1', 'u1', 'example-app');
    await row('p2', 'u1', 'example-app');
    await row('p3', 'u1', '');
    await row('p4', 'u2', 'acme');
    expect(await as('u1', () => projectsOfSessions(TENANT))).toEqual(new Map([['p1', 'example-app'], ['p2', 'example-app'], ['p3', '/home/user/code/example']]));
  });

  describe('the project of a session', () => {
    const DAY = 86_400_000;
    const at = HOUR - 100 * DAY;
    const sql = (author: string, text: string, params: unknown[]) => as(author, async () => tenantQuery(await openPgPool(), TENANT, text, params));
    const session = (id: string, project: string, author = 'u1') => sql(author,
      `INSERT INTO memory_metadata (tenant, id, source_type, title, project_id, project_path, author_sub, indexed_at) VALUES ($1, $2, 'session', 'A title', $3, '/home/user/code/example', $4, 1)`,
      [TENANT, id, project, author]);
    const projects = async (id: string) => (await as('u1', () => readBuckets(TENANT, at - 60 * DAY, at + 5 * DAY))).filter((b) => b.session === id).map((b) => b.project);
    const stored = async (id: string) => (await sql('u1', `SELECT projects ->> $2 AS p FROM token_usage WHERE tenant = $1 AND projects ? $2 ORDER BY day`, [TENANT, id])).rows.map((r: { p: string }) => r.p);

    test('a report stores the project of a session that the server has', async () => {
      await session('q1', 'example-app');
      await session('q2', '');
      await write('u1', upload([bucket({ hour: at, session: 'q1' }), bucket({ hour: at, session: 'q2' }), bucket({ hour: at, session: '' })]));
      expect(await stored('q1')).toEqual(['example-app']);
      expect(await projects('q2')).toEqual(['/home/user/code/example']);
      expect(await projects('')).toEqual(['']);
    });

    test('a session that arrives after its tokens, moves and goes away changes each of its days', async () => {
      await write('u1', upload([bucket({ hour: at, session: 'q3' }), bucket({ hour: at + DAY, session: 'q3' })]));
      expect(await stored('q3')).toEqual(['', '']);
      await session('q3', 'example-app');
      expect(await stored('q3')).toEqual(['example-app', 'example-app']);
      await sql('u1', `UPDATE memory_metadata SET project_id = 'acme' WHERE tenant = $1 AND id = 'q3'`, [TENANT]);
      expect(await projects('q3')).toEqual(['acme', 'acme']);
      expect(await projects('q1')).toEqual(['example-app']);
      await sql('u1', `DELETE FROM memory_metadata WHERE tenant = $1 AND id = 'q3'`, [TENANT]);
      expect(await stored('q3')).toEqual(['', '']);
    });

    test('a day with no projects reads them from the sessions, and the fill gives them to it', async () => {
      const day = Math.floor((at - 50 * DAY) / DAY) * DAY;
      await session('q4', 'example-app');
      await write('u1', upload([bucket({ hour: day, session: 'q4' })]), 'tablet');
      await sql('u1', `UPDATE token_usage SET projects = NULL WHERE tenant = $1 AND device_id = 'tablet'`, [TENANT]);
      await sql('u1', `DELETE FROM token_usage_sessions WHERE tenant = $1 AND device_id = 'tablet'`, [TENANT]);
      expect(await projects('q4')).toEqual(['example-app']);
      await as('u1', () => fillProjects(TENANT, { deviceId: 'tablet', authorSub: 'u1' }));
      expect(await stored('q4')).toEqual(['example-app']);
      await sql('u1', `UPDATE memory_metadata SET project_id = 'acme' WHERE tenant = $1 AND id = 'q4'`, [TENANT]);
      expect(await projects('q4')).toEqual(['acme']);
    });
  });

  describe('the work of a report', () => {
    const DAY = 86_400_000;
    const DAYS = 340;
    const SESSIONS = 40;
    const today = Math.floor(HOUR / DAY) * DAY;
    const device = { deviceId: 'server', authorSub: 'u3' };
    const list = (day: number) => Array.from({ length: SESSIONS }, (_, i) => bucket({ hour: day + (i % 24) * 3_600_000, session: `w-${day / DAY}-${i}` }));
    const db = async (text: string, params: unknown[] = []) => as('u3', async () => tenantQuery(await openPgPool(), TENANT, text, params));

    /** The statements that a call sends on the tables of the usage, with their parameters. */
    async function sentBy(fn: () => Promise<void>): Promise<Array<{ sql: string; params: unknown[] }>> {
      const sent: Array<{ sql: string; params: unknown[] }> = [];
      const send = pg.Client.prototype.query;
      pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
        if (typeof args[0] === 'string' && /token_usage|memory_metadata/.test(args[0])) sent.push({ sql: args[0], params: args[1] });
        return (send as any).apply(this, args);
      } as typeof send;
      try { await fn(); } finally { pg.Client.prototype.query = send; }
      return sent;
    }

    beforeAll(async () => {
      const days = Array.from({ length: DAYS }, (_, i) => today - (DAYS - 1 - i) * DAY);
      const text = days.map((day) => packDay(day, upload(list(day)).buckets.map((b) => ({ ...b, version: 1 }))));
      // The rows of before the column `projects`.
      await db(`INSERT INTO token_usage (tenant, author_sub, device_id, day, buckets) SELECT $1, 'u3', 'server', x.day, x.buckets
        FROM unnest($2::bigint[], $3::text[]) AS x(day, buckets)`, [TENANT, days, text]);
    });

    // On 2026-12-31 a report of one day also filled ten older days in its request, and the request took 864 ms (issue #120).
    test('a report reads and writes the days that it holds, and leaves the older days to the fill', async () => {
      const filled = async () => (await db(`SELECT day FROM token_usage WHERE tenant = $1 AND device_id = 'server' AND projects IS NOT NULL ORDER BY day DESC`, [TENANT])).rows.map((r: { day: string }) => Number(r.day));
      const sent = await sentBy(() => write('u3', upload([bucket({ hour: today, session: 'w-new' })]), 'server'));
      expect(await filled()).toEqual([today]);
      const looked = sent.find((s) => s.sql.includes('FROM memory_metadata'))!;
      expect((looked.params[1] as string[]).length).toBe(SESSIONS + 1);

      await as('u3', () => fillProjects(TENANT, device));
      expect(await filled()).toEqual(Array.from({ length: 11 }, (_, i) => today - i * DAY));
    });

    test('a report finds its day in the index, with no read of the other days', async () => {
      const sent = await sentBy(() => write('u3', upload([bucket({ hour: today, session: 'w-new', input: 2_000_000 })]), 'server'));
      const read = sent.find((s) => /SELECT day, buckets, projects/.test(s.sql))!;
      const plan = (await db(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${read.sql}`, read.params)).rows[0]['QUERY PLAN'][0].Plan;
      expect(plan['Shared Hit Blocks'] + plan['Shared Read Blocks']).toBeLessThan(30);
    });
  });

  test('a member and another workspace do not see the rows', async () => {
    await write('u2', upload([bucket({ output: 7 })]), 'desktop');
    expect((await read('u2')).map((r) => r.device)).toEqual(['desktop']);
    expect(await read('u1', `${TENANT}_other`)).toEqual([]);
  });
});
