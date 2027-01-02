/**
 * The PostgreSQL of a test file: PGlite in the memory of the test process, behind a socket (@munhq/data-kit/memory-postgres).
 * No test starts a database server.
 *
 * The package comes with the server of chat-recall. A public clone that installs only the engine and the CLI does not have
 * it: there the Postgres tests use DATABASE_URL, or skip.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { MemoryPostgres } from '@munhq/data-kit/memory-postgres';

const PACKAGES = ['@munhq/data-kit/memory-postgres', '@electric-sql/pglite', '@electric-sql/pglite-pgvector'];

/** Whether this install holds the packages of the PostgreSQL in memory. */
export const canOpenPostgres = ((): boolean => {
  const require = createRequire(import.meta.url);
  try {
    for (const name of PACKAGES) require.resolve(name);
    return true;
  } catch {
    return false;
  }
})();

/** An empty PostgreSQL, or the copy of the one that `storeMemoryPostgres` wrote to `file`. */
export async function openMemoryPostgres(file?: string): Promise<MemoryPostgres> {
  const { startMemoryPostgres } = await import('@munhq/data-kit/memory-postgres');
  const { vector } = await import('@electric-sql/pglite-pgvector');
  const { btree_gin } = await import('@electric-sql/pglite/contrib/btree_gin');
  const { pg_trgm } = await import('@electric-sql/pglite/contrib/pg_trgm');
  return startMemoryPostgres({
    extensions: { vector, btree_gin, pg_trgm },
    connectionLocks: true,
    ...(file && { data: new Blob([readFileSync(file)]) }),
  });
}

/** Write the files of a database, for the test files that open a copy. */
export async function storeMemoryPostgres(database: MemoryPostgres, file: string): Promise<void> {
  writeFileSync(file, Buffer.from(await (await database.dump()).arrayBuffer()));
}
