import { expect, inject } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './test/pg-driver.js';
import { APP_ROLE, usesClickhouse, usesPostgres } from './test/postgres-files.js';

// The OpenCode config folder is found through XDG_CONFIG_HOME. A test that runs
// the installer must not write into the developer's real OpenCode config, so
// every test process gets its own config folder.
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), 'cr-test-xdg-'));

// resolveBackend() is fail-closed: an unset CHAT_RECALL_STORAGE throws instead
// of silently falling back to sqlite (a misconfigured server must not boot onto
// a local file). Tests are the one place sqlite is a legitimate backend, so the
// suite opts in explicitly here. Postgres-mode runs (store parity/isolation)
// export CHAT_RECALL_STORAGE=postgres + DATABASE_URL themselves.
if (!process.env.CHAT_RECALL_STORAGE) {
  process.env.CHAT_RECALL_STORAGE = 'sqlite';
}

// Postgres tests connect as the unprivileged role test/pg-global-setup.ts
// prepared, so row-level security applies to them as it does in production.
// Setup that needs the privileged role reads pgAdminUrl() from
// packages/engine/src/test-support/pg-urls.ts.
const pgAppUrl = inject('pgAppUrl');
if (pgAppUrl) {
  if (process.env.DATABASE_URL) process.env.DATABASE_URL = pgAppUrl;
  if (process.env.CHAT_RECALL_DATABASE_URL) process.env.CHAT_RECALL_DATABASE_URL = pgAppUrl;
}
const pgAdmin = inject('pgAdminUrl');
if (pgAdmin) process.env.CHAT_RECALL_TEST_ADMIN_DATABASE_URL = pgAdmin;

// With no DATABASE_URL, a test file that uses Postgres opens one in its memory, with the schema. A file that uses
// ClickHouse gets a database of its own.
const testFile = expect.getState().testPath!;
async function ask<T>(from: string): Promise<T> {
  const res = await fetch(from);
  if (!res.ok) throw new Error(`the tests have no database: ${await res.text()}`);
  return await res.json() as T;
}
const schema = inject('pgSchema');
if (schema && usesPostgres(testFile)) {
  const { openMemoryPostgres } = await import('./test/memory-postgres.js');
  const database = await openMemoryPostgres((await ask<{ file: string }>(schema)).file);
  process.env.DATABASE_URL = database.urlOf(APP_ROLE);
  process.env.CHAT_RECALL_TEST_ADMIN_DATABASE_URL = database.url;
  // It ends with the process of the test file: a pool that the store keeps open then hears no cut connection.
}
const clickhouseDatabases = inject('clickhouseDatabases');
if (clickhouseDatabases && usesClickhouse(testFile)) {
  process.env.TEST_CLICKHOUSE_URL = (await ask<{ url: string }>(clickhouseDatabases)).url;
}
