/**
 * A cut of the connection by Postgres reaches the query that runs, and the process goes on (#95).
 *
 * On 2027-01-01 Postgres restarted twice, and each web pod and each worker stopped with "Connection terminated
 * unexpectedly": Node stops a process on an `error` event that nobody hears. This child process has no test runner that
 * hears the event in its place.
 */
import { spawn } from 'node:child_process';
import { describe, expect, test } from 'vitest';

const url = process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;

const CHILD = `
import { pgPool } from ${JSON.stringify(new URL('./clients.ts', import.meta.url).href)};
import { job } from ${JSON.stringify(new URL('./rules.ts', import.meta.url).href)};
await job('test', async () => {
  const pool = pgPool(process.env.TEST_URL, { max: 2 });
  const admin = pgPool(process.env.TEST_URL, { max: 1 });
  const held = await pool.connect();
  const idle = await pool.connect();
  const pids = [];
  for (const c of [held, idle]) pids.push((await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid); // desk: allow Q-PERF-5 each connection names its own process
  idle.release();
  await admin.query('SELECT pg_terminate_backend(p) FROM unnest($1::int[]) p', [pids]);
  await new Promise((r) => setTimeout(r, 300));
  const broken = await held.query('SELECT 1').then(() => 'answered', () => 'refused');
  held.release(true);
  const next = (await pool.query('SELECT 2 AS n')).rows[0].n;
  console.log(JSON.stringify({ broken, next }));
  await Promise.all([pool.end(), admin.end()]);
});
`;

describe.skipIf(!url)('a connection that Postgres ends', () => {
  test('the process goes on, and its next query gets a new connection', async () => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', CHILD], { env: { ...process.env, TEST_URL: url }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (b) => { out += b; });
    child.stderr.on('data', (b) => { err += b; });
    const code = await new Promise((done) => child.on('close', done));
    expect(code, err).toBe(0);
    expect(JSON.parse(out.trim().split('\n').at(-1)!)).toEqual({ broken: 'refused', next: 2 });
  }, 30_000);
});
