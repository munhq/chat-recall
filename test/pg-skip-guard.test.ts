/**
 * A run in which a Postgres test skips must fail (test/pg-skip-guard.ts).
 *
 * Each test starts vitest with the configuration of the repository on one file of test/fixtures/pg-skip-guard, because
 * the exit code of the run is the thing that a check reads.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { canOpenPostgres } from './memory-postgres.js';
import { givenDatabaseUrl } from './postgres-files.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

async function runFixture(name: string, ...flags: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'cr-pg-guard-'));
  const summary = join(dir, 'summary.json');
  // The variables of this worker belong to this run.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(VITEST|TEST$|NODE_ENV$|GITHUB_ACTIONS$)/.test(key)));
  try {
    const child = spawn(process.execPath, [
      join(ROOT, 'node_modules/vitest/vitest.mjs'), 'run', '--config', 'test/fixtures/pg-skip-guard/vitest.config.ts', name, ...flags,
    ], { cwd: ROOT, env: { ...env, CHAT_RECALL_PG_SUMMARY: summary } });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    const code = await new Promise((done) => child.once('close', done));
    return { code, output, summary: JSON.parse(readFileSync(summary, 'utf8')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!canOpenPostgres && !givenDatabaseUrl())('the guard of the Postgres tests', () => {
  test('a Postgres test that skips fails the run, and the output names it', async () => {
    const { code, output, summary } = await runFixture('skips.pg.test.ts');
    expect(code, output).toBe(1);
    expect(output).toContain('Postgres tests: 1 ran in 1 files, 1 skipped');
    expect(output).toContain('skips.pg.test.ts > the Postgres half > needs a database');
    expect(summary).toEqual({ files: 1, ran: 1, skipped: 1 });
  }, 60_000);

  test('a Postgres test that runs passes on a real database', async () => {
    const { code, output, summary } = await runFixture('runs.pg.test.ts');
    expect(code, output).toBe(0);
    expect(summary).toEqual({ files: 1, ran: 1, skipped: 0 });
  }, 60_000);

  test('a run with a name filter may skip', async () => {
    const { code, output } = await runFixture('skips.pg.test.ts', '-t', 'one test runs');
    expect(code, output).toBe(0);
  }, 60_000);
});
