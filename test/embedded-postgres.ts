/**
 * The PostgreSQL of a test run, on a machine that sets no DATABASE_URL.
 *
 * The runners of desk have no database, so the tests that need one skipped there and their check passed with no assertion.
 * This starts the PostgreSQL of test/postgres-tools.mjs, which has pgvector, on a free port with a data folder of its own.
 *
 * CHAT_RECALL_TEST_POSTGRES_TOOLS names a folder that test/postgres-tools.mjs made (the Buck2 shards share one). Without
 * it, the first run installs the folder into the npm cache of the machine, and the next runs read it there.
 */
import { chmodSync, cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-ignore: a script with no types.
import { installPostgresTools, toolsKey } from './postgres-tools.mjs';
// @ts-ignore: a script with no types.
import { toolsFolder } from './tools-folder.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

export interface EmbeddedPostgres {
  /** The URL of a database for the superuser. */
  adminUrl: (database: string) => string;
  stop: () => Promise<void>;
}

export async function embeddedPostgres(): Promise<EmbeddedPostgres> {
  let tools: string = await toolsFolder(process.env.CHAT_RECALL_TEST_POSTGRES_TOOLS, 'postgres', toolsKey(), installPostgresTools);
  let copy = '';
  if (process.getuid?.() === 0) {
    // PostgreSQL refuses to run as root. As another user, it reads its programs from a folder that every user can open.
    copy = mkdtempSync(join(tmpdir(), 'cr-test-pg-'));
    cpSync(tools, copy, { recursive: true, verbatimSymlinks: true });
    chmodSync(copy, 0o755);
    tools = copy;
  }
  const remove = () => { if (copy) rmSync(copy, { recursive: true, force: true }); };
  try {
    Object.assign(process.env, { REQUEST_BUDGET_TOOLS: tools, REQUEST_BUDGET_APP: ROOT });
    // @ts-ignore: a module of the check `request-budget`, with no types.
    const { startPostgres } = await import('./request-budget/postgres.mjs');
    // Several shards run on one worker, and the data of a test file is small.
    const server = await startPostgres({ shared_buffers: '64MB', maintenance_work_mem: '64MB', max_wal_size: '1GB', max_connections: '200' }) as
      { url: (role: string) => string; stop: () => Promise<void> };
    return {
      adminUrl: (database) => {
        const url = new URL(server.url('postgres'));
        url.pathname = `/${database}`;
        return url.toString();
      },
      stop: async () => { try { await server.stop(); } finally { remove(); } },
    };
  } catch (error) {
    remove();
    throw error;
  }
}
