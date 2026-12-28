// A PostgreSQL of its own for the check `request-budget`: the binaries of the package @embedded-postgres/linux-x64, a
// free port on 127.0.0.1, and a data folder that `stop` and the end of the process remove.
import { execFile, spawn } from 'node:child_process';
import { chownSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const { REQUEST_BUDGET_TOOLS: tools, REQUEST_BUDGET_APP: app } = process.env;
if (!tools || !app) throw new Error('REQUEST_BUDGET_TOOLS or REQUEST_BUDGET_APP is not set: run sh scripts/request-budget.sh');
const BIN = join(tools, 'node_modules/@embedded-postgres/linux-x64/native/bin');
const START_MS = 30_000;
/** PostgreSQL refuses to run as root, and a runner can be a container of root. This is the user `nobody`. */
const NOBODY = 65_534;
const user = process.getuid() === 0 ? { uid: NOBODY, gid: NOBODY } : {};

const SETTINGS = {
  listen_addresses: '127.0.0.1',
  unix_socket_directories: '',
  // A container has 64 MB in /dev/shm.
  dynamic_shared_memory_type: 'mmap',
  shared_buffers: '512MB',
  maintenance_work_mem: '256MB',
  max_wal_size: '4GB',
  // The data ends with the check.
  fsync: 'off',
  synchronous_commit: 'off',
  full_page_writes: 'off',
  // The seed runs VACUUM ANALYZE, so no background work runs in a measurement.
  autovacuum: 'off',
  // ANALYZE reads 300 rows for each step of this target. The largest table has about 60,000 rows, so it reads all of them.
  // With the default of 100 it reads a random part, and the plan and the blocks of a query changed between two runs.
  default_statistics_target: '250',
};

async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

/** The driver of the app, so the check needs no other one. */
const pg = createRequire(join(app, 'packages/engine/dist/index.js'))('pg');

/** A connection to a database. */
export async function connect(url) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}

/** Start an empty PostgreSQL: its URL for a role, and the call that ends it. */
export async function startPostgres() {
  const dir = mkdtempSync(join(tmpdir(), 'request-budget-pg-'));
  if (user.uid) chownSync(dir, user.uid, user.gid);
  const data = join(dir, 'data');
  await promisify(execFile)(join(BIN, 'initdb'), ['-D', data, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C', '--no-sync'], { ...user, cwd: dir });
  const port = await freePort();
  const options = Object.entries(SETTINGS).flatMap(([name, value]) => ['-c', `${name}=${value}`]);
  const server = spawn(join(BIN, 'postgres'), ['-D', data, '-p', String(port), ...options], { ...user, cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
  let output = '';
  server.stderr.on('data', (d) => (output = (output + d).slice(-4000)));
  const ended = new Promise((done) => server.once('exit', done));
  const kill = () => {
    server.kill('SIGQUIT');
    rmSync(dir, { recursive: true, force: true });
  };
  process.once('exit', kill);
  const url = (role) => `postgres://${role}@127.0.0.1:${port}/postgres`;
  for (const start = Date.now(); ; await new Promise((done) => setTimeout(done, 50))) {
    try {
      await (await connect(url('postgres'))).end();
      break;
    } catch (e) {
      if (server.exitCode !== null || Date.now() - start > START_MS) throw new Error(`PostgreSQL did not start: ${e.message}\n${output}`);
    }
  }
  return {
    url,
    stop: async () => {
      process.off('exit', kill);
      server.kill('SIGINT');
      await ended;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
