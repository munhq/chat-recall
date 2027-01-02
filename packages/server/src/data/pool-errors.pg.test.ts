/**
 * A cut of the connection by Postgres reaches the query that runs, and the process goes on (#95).
 *
 * On 2027-01-01 Postgres restarted twice, and each web pod and each worker stopped with "Connection terminated
 * unexpectedly": Node stops a process on an `error` event that nobody hears. This child process has no test runner that
 * hears the event in its place.
 */
import { spawn } from 'node:child_process';
import { expect, test } from 'vitest';
import { openMemoryPostgres } from '../../../../test/memory-postgres.js';

const CHILD = `
import { pgPool } from ${JSON.stringify(new URL('./clients.ts', import.meta.url).href)};
import { job } from ${JSON.stringify(new URL('./rules.ts', import.meta.url).href)};
await job('test', async () => {
  const pool = pgPool(process.env.TEST_URL, { max: 2 });
  const held = await pool.connect();
  const idle = await pool.connect();
  await held.query('SELECT 1');
  await idle.query('SELECT 1');
  idle.release();
  console.log('ready');
  // The test ends both connections, and then the input.
  for await (const _ of process.stdin);
  const broken = await held.query('SELECT 1').then(() => 'answered', () => 'refused');
  held.release(true);
  const next = (await pool.query('SELECT 2 AS n')).rows[0].n;
  console.log(JSON.stringify({ broken, next }));
  await pool.end();
});
`;

test('Postgres ends the connections, the process goes on, and its next query gets a new connection', async () => {
  const database = await openMemoryPostgres();
  try {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', CHILD], { env: { ...process.env, TEST_URL: database.url }, stdio: 'pipe' });
    let out = '';
    let err = '';
    child.stdout.on('data', (b) => {
      const before = out;
      out += b;
      if (before.includes('ready') || !out.includes('ready')) return;
      database.disconnect();
      // The child hears the end of its connections before the end of its input.
      setTimeout(() => child.stdin.end(), 300);
    });
    child.stderr.on('data', (b) => { err += b; });
    const code = await new Promise((done) => child.on('close', done));
    expect(code, err).toBe(0);
    expect(JSON.parse(out.trim().split('\n').at(-1)!)).toEqual({ broken: 'refused', next: 2 });
  } finally {
    await database.stop();
  }
}, 30_000);
