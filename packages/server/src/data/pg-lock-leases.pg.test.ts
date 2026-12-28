import { afterEach, describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PgLockLeases } from './pg-lock-leases.js';
import { job } from './rules.js';

const url = process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;

describe.skipIf(!url)('leases as locks of Postgres', () => {
  const open: PgLockLeases[] = [];
  const name = randomUUID();
  const worker = () => { const l = new PgLockLeases(url!, name); open.push(l); return l; };
  afterEach(async () => { await Promise.all(open.splice(0).map((l) => l.close())); });

  test('one of two workers gets each session', () => job('test', async () => {
    const [a, b] = [worker(), worker()];
    const ids = Array.from({ length: 50 }, (_, i) => `s${i}`);
    const [x, y] = await Promise.all([a.claim('t', ids, 60_000), b.claim('t', ids, 60_000)]);
    expect([...x, ...y].sort()).toEqual([...ids].sort());
  }));

  test('a release, the end of the time and the end of a worker each free the session', () => job('test', async () => {
    const [a, b] = [worker(), worker()];
    expect((await a.claim('t', ['s1', 's2', 's3'], 60_000)).sort()).toEqual(['s1', 's2', 's3']);
    expect(await b.claim('t', ['s1', 's2', 's3'], 60_000)).toEqual([]);
    await a.release('t', ['s1']);
    expect(await b.claim('t', ['s1'], 60_000)).toEqual(['s1']);
    await a.claim('t', ['short'], 1);
    await new Promise((r) => setTimeout(r, 10));
    expect((await a.held('t')).sort()).toEqual(['s2', 's3']);
    expect(await b.claim('t', ['short'], 60_000)).toEqual(['short']);
    await a.close();
    await expect.poll(() => b.claim('t', ['s2'], 60_000)).toEqual(['s2']);
  }));
});
