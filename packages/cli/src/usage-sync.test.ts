import { afterEach, beforeEach, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncUsage } from './usage-sync.js';

let dir: string;
const before = process.env.CHAT_RECALL_DATA_DIR;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'usage-sync-')); process.env.CHAT_RECALL_DATA_DIR = dir; });
afterEach(() => {
  if (before === undefined) delete process.env.CHAT_RECALL_DATA_DIR; else process.env.CHAT_RECALL_DATA_DIR = before;
  rmSync(dir, { recursive: true, force: true });
});

const cred = { serverUrl: 'https://recall.example/', token: 't' };
const T0 = 1_800_000_000_000;
const bucket = { hour: 3_600_000, accountId: '', account: '', tool: 'claude', session: '', origin: '', provider: '', model: 'm', replies: 1, input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 } as const;

function server(status: number | ((buckets: unknown[]) => number)) {
  const sent: number[] = [];
  const f = (async (_url: string, init: RequestInit) => {
    const { buckets } = JSON.parse(String(init.body)) as { buckets: unknown[] };
    sent.push(buckets.length);
    return new Response('{}', { status: typeof status === 'number' ? status : status(buckets) });
  }) as unknown as typeof fetch;
  return { sent, fetch: f };
}
function collector() {
  const states: unknown[] = [];
  const state = { version: 1, tools: {} };
  return { states, state, collect: async (s: unknown) => { states.push(s); return { buckets: Array.from({ length: 1500 }, () => ({ ...bucket })), state, failed: [] }; } };
}

test('a report goes out in parts, and the next one waits five minutes and continues', async () => {
  const s = server(200); const c = collector();
  expect(await syncUsage(cred, { now: T0, fetch: s.fetch, collect: c.collect as never })).toBe(1500);
  expect(s.sent).toEqual([0, 1000, 500]);
  expect(await syncUsage(cred, { now: T0 + 60_000, fetch: s.fetch, collect: c.collect as never })).toBeNull();
  await syncUsage(cred, { now: T0 + 301_000, fetch: s.fetch, collect: c.collect as never });
  expect(c.states).toEqual([null, c.state]);
});

test('a server with no usage route costs no read of the transcripts', async () => {
  const s = server(404); const c = collector();
  expect(await syncUsage(cred, { now: T0, fetch: s.fetch, collect: c.collect as never })).toBeNull();
  expect(c.states).toEqual([]);
});

test('a refused part keeps the old state, so the next sync sends it again', async () => {
  const c = collector();
  await expect(syncUsage(cred, { now: T0, fetch: server((b) => (b.length === 500 ? 500 : 200)).fetch, collect: c.collect as never })).rejects.toThrow('HTTP 500');
  await syncUsage(cred, { now: T0 + 1000, fetch: server(200).fetch, collect: c.collect as never });
  expect(c.states).toEqual([null, null]);
});

test('a part that the server limits goes out again after the time the server asks for', async () => {
  const c = collector(); const waits: number[] = []; const sent: number[] = [];
  let limited = 2;
  const f = (async (_url: string, init: RequestInit) => {
    const { buckets } = JSON.parse(String(init.body)) as { buckets: unknown[] };
    sent.push(buckets.length);
    if (buckets.length === 1000 && limited-- > 0) return new Response('{}', { status: 429, headers: { 'retry-after': '3' } });
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  expect(await syncUsage(cred, { now: T0, fetch: f, collect: c.collect as never, wait: async (ms) => { waits.push(ms); } })).toBe(1500);
  expect(sent).toEqual([0, 1000, 1000, 1000, 500]);
  expect(waits).toEqual([3000, 3000]);
  expect(c.states).toEqual([null]);
});

test('a changed rule reads all time again, one time', async () => {
  const c = collector(); const s = server(200);
  const skipped = { rules: '["/home/user/acme"]', skip: () => true };
  const run = (minute: number, rule: typeof skipped | null) => syncUsage(cred, { now: T0 + minute * 60_000, fetch: s.fetch, collect: c.collect as never, skipped: rule });
  await run(0, null);
  await run(6, skipped);
  await run(12, skipped);
  await run(18, null);
  expect(c.states).toEqual([null, null, c.state, null]);
});
