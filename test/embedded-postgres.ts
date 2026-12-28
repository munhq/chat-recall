/**
 * A PostgreSQL for one test file, on a machine that sets no DATABASE_URL.
 *
 * The runners of desk have no database, so a test that needs one was skipped
 * there and its check passed with no assertion. This starts the PostgreSQL of
 * the check `request-budget`: the public package @embedded-postgres/linux-x64
 * (test/request-budget/tools), on a free port, with a data folder of its own.
 * It has no pgvector, and the schema of the app goes on without it.
 */
import { execFile } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const run = promisify(execFile);

/** The package holds the programs for this platform only. */
export const canEmbedPostgres = process.platform === 'linux' && process.arch === 'x64';

/** How long a stop waits for the connections of the app. */
const CLOSE_MS = 20_000;

/**
 * Wait until this is the only connection. ensurePgSchema builds its indexes in the background on a connection of its
 * own, and a server that stops during the build ends the test run with the error 57P01.
 */
async function othersClosed(url: string): Promise<void> {
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    for (const start = Date.now(); Date.now() - start < CLOSE_MS; await new Promise((done) => setTimeout(done, 50))) {
      const { rowCount } = await admin.query(
        `SELECT 1 FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()`);
      if (!rowCount) return;
    }
  } finally {
    await admin.end();
  }
  throw new Error(`a connection to the PostgreSQL of the test is open after ${CLOSE_MS} ms`);
}

/** Start it. `url` connects as a role that owns its tables and that row-level security applies to. */
export async function embeddedPostgres(): Promise<{ url: string; stop: () => Promise<void> }> {
  const tools = mkdtempSync(join(tmpdir(), 'cr-test-pg-'));
  const remove = () => rmSync(tools, { recursive: true, force: true });
  try {
    // PostgreSQL refuses to run as root. As another user, it reads its programs below this folder.
    chmodSync(tools, 0o755);
    for (const file of ['package.json', 'package-lock.json']) copyFileSync(join(ROOT, 'test/request-budget/tools', file), join(tools, file));
    await run('npm', ['ci', '--prefix', tools, '--no-audit', '--no-fund', '--ignore-scripts', '--loglevel=error']);
    await run(process.execPath, [join(tools, 'node_modules/@embedded-postgres/linux-x64/scripts/hydrate-symlinks.js')]);
    Object.assign(process.env, { REQUEST_BUDGET_TOOLS: tools, REQUEST_BUDGET_APP: ROOT });
    // @ts-ignore: a module of the check, with no types.
    const { startPostgres } = await import('./request-budget/postgres.mjs');
    const server = await startPostgres() as { url: (role: string) => string; stop: () => Promise<void> };
    const admin = new pg.Client({ connectionString: server.url('postgres') });
    await admin.connect();
    await admin.query('CREATE ROLE app LOGIN NOSUPERUSER NOBYPASSRLS');
    await admin.query('GRANT CREATE ON DATABASE postgres TO app');
    await admin.query('GRANT USAGE, CREATE ON SCHEMA public TO app');
    await admin.end();
    return { url: server.url('app'), stop: async () => {
      try { await othersClosed(server.url('postgres')); } finally { await server.stop(); remove(); }
    } };
  } catch (error) {
    remove();
    throw error;
  }
}
