/**
 * Postgres-backed tests connect as a role that row-level security applies to.
 *
 * Every Postgres test reads DATABASE_URL, and in CI and in a local Docker run
 * that URL names the container's bootstrap role: SUPERUSER and BYPASSRLS.
 * PostgreSQL skips row-level security for such a role, and FORCE ROW LEVEL
 * SECURITY does not change that. Production connects as a role that owns the
 * tables and has neither attribute. So an RLS defect passed every test here and
 * failed every production sync for eight days:
 *
 *   42501: new row violates row-level security policy "author_visibility"
 *          for table "compute_cache"
 *
 * When DATABASE_URL is privileged, this setup creates APP_ROLE with the
 * production shape and hands the test workers a URL for it (see
 * vitest.setup.ts). The privileged URL stays available to the tests as
 * CHAT_RECALL_TEST_ADMIN_DATABASE_URL, for setup that production never does:
 * creating roles, granting, and reading or seeding rows past RLS.
 *
 * When DATABASE_URL already names an unprivileged role, the tests use it as
 * given, and CHAT_RECALL_TEST_ADMIN_DATABASE_URL may name the admin role.
 *
 * With no DATABASE_URL, each test file opens a PostgreSQL in its own memory
 * (test/memory-postgres.ts). This setup builds the schema one time, when the
 * first test file asks for it, and each file opens a copy. So a run of other
 * tests does not pay for it, and the files run at the same time. ClickHouse starts
 * when a file reads TEST_CLICKHOUSE_URL.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import type { TestProject } from 'vitest/node';
import { embeddedClickhouse } from './embedded-clickhouse.js';
import { canOpenPostgres, openMemoryPostgres, storeMemoryPostgres } from './memory-postgres.js';
import { APP_ROLE, canEmbedClickhouse, givenDatabaseUrl } from './postgres-files.js';

const APP_PASSWORD = 'cr_app_test_pw';

declare module 'vitest' {
  export interface ProvidedContext {
    /** The URL the Postgres tests connect with. Empty when there is no Postgres. */
    pgAppUrl: string;
    /** A privileged URL for test setup. Empty when none is known. */
    pgAdminUrl: string;
    /** Answers a GET with the file of a database that has the schema. Empty when the URLs above apply, or there is no Postgres. */
    pgSchema: string;
    /** Answers a GET with the URL of a new ClickHouse database. Empty when TEST_CLICKHOUSE_URL is set, or there is none. */
    clickhouseDatabases: string;
  }
}

function withRole(url: string, user: string, password: string): string {
  const u = new URL(url);
  u.username = user;
  u.password = password;
  return u.toString();
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const given = givenDatabaseUrl();
  project.provide('pgAppUrl', given);
  project.provide('pgAdminUrl', process.env.CHAT_RECALL_TEST_ADMIN_DATABASE_URL || '');
  project.provide('pgSchema', '');
  project.provide('clickhouseDatabases', '');
  const services: Service[] = [];
  if (given) {
    const appUrl = await prepareAppRole(given);
    if (appUrl) {
      project.provide('pgAppUrl', appUrl);
      project.provide('pgAdminUrl', given);
    }
  } else if (canOpenPostgres) {
    const schema = await serve(buildSchema, async ({ file }) => ({ file }));
    services.push(schema);
    project.provide('pgSchema', schema.url);
  }
  if (!process.env.TEST_CLICKHOUSE_URL && canEmbedClickhouse) {
    const clickhouse = await serve(embeddedClickhouse, async (server, n) => ({ url: await server.database(`cr_test_${n}`) }));
    services.push(clickhouse);
    project.provide('clickhouseDatabases', clickhouse.url);
  }
  return async () => { await Promise.all(services.map((service) => service.stop())); };
}

interface Service { url: string; stop: () => Promise<void> }

/** The file of a database that has the schema and the role of the tests. */
async function buildSchema(): Promise<{ file: string; stop: () => Promise<void> }> {
  const folder = mkdtempSync(join(tmpdir(), 'cr-test-schema-'));
  const stop = async () => rmSync(folder, { recursive: true, force: true });
  const database = await openMemoryPostgres();
  try {
    await prepareAppRole(database.url);
    await bootstrapSchema(database.urlOf(APP_ROLE));
    const file = join(folder, 'schema.tar');
    await storeMemoryPostgres(database, file);
    return { file, stop };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    await database.stop();
  }
}

/** A local address that makes its service at the first request, and answers each request with the result of `create`. */
async function serve<S extends { stop: () => Promise<void> }>(start: () => Promise<S>, create: (server: S, n: number) => Promise<object>): Promise<Service> {
  let started: Promise<S> | undefined;
  let last: Promise<unknown> = Promise.resolve();
  let count = 0;
  const http = createServer((_req, res) => {
    const made = last.then(async () => create(await (started ??= start()), ++count));
    last = made.catch(() => {});
    made.then(
      (database) => res.end(JSON.stringify(database)),
      (error) => { res.statusCode = 500; res.end(String(error?.stack ?? error)); },
    );
  });
  await new Promise<void>((done) => http.listen(0, '127.0.0.1', done));
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    stop: async () => {
      http.closeAllConnections();
      http.close();
      await (await started?.catch(() => undefined))?.stop();
    },
  };
}

/**
 * Build the schema once, as the role that owns the tables, so that each copy has it. ensurePgSchema builds its indexes
 * in the background: a test that ran during that build found no index, or counted the statements of the build.
 */
async function bootstrapSchema(url: string): Promise<void> {
  await import('./pg-driver.js');
  const { buildConcurrentIndexes, closePgPools, CONCURRENT_INDEXES, ensurePgSchema } = await import('../packages/engine/src/core/store/pg-pool.js');
  await ensurePgSchema(url);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    for (const start = Date.now(); ; await new Promise((done) => setTimeout(done, 50))) {
      // It returns at once while the background build holds the lock.
      await buildConcurrentIndexes(client);
      const { rows } = await client.query(
        `SELECT (SELECT count(*)::int FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid WHERE c.relname = ANY($1) AND i.indisvalid) AS built,
                (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()) AS others`,
        [CONCURRENT_INDEXES.map((index) => index.name)]);
      if (rows[0].built === CONCURRENT_INDEXES.length && rows[0].others === 0) return;
      if (Date.now() - start > 30_000) throw new Error(`the schema of the tests is not complete: ${JSON.stringify(rows[0])}`);
    }
  } finally {
    await client.end();
    await closePgPools();
  }
}

/** Make APP_ROLE in the database of a privileged URL and give its URL. Null when the URL names an unprivileged role. */
async function prepareAppRole(given: string): Promise<string | null> {
  const admin = new pg.Client({ connectionString: given });
  await admin.connect();
  try {
    const me = (await admin.query(
      `SELECT current_user AS name, rolsuper, rolbypassrls,
              current_setting('server_version_num')::int AS version
         FROM pg_roles WHERE rolname = current_user`,
    )).rows[0];
    if (!me.rolsuper && !me.rolbypassrls) return null;

    const role = admin.escapeIdentifier(APP_ROLE);
    // `vector` is not a trusted extension, so a role without SUPERUSER cannot
    // create it. The store's own CREATE EXTENSION IF NOT EXISTS then finds it.
    for (const ext of ['vector', 'btree_gin', 'pg_trgm']) {
      await admin.query(`CREATE EXTENSION IF NOT EXISTS ${ext}`);
    }
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${admin.escapeLiteral(APP_ROLE)}) THEN
        CREATE ROLE ${role} LOGIN;
      END IF;
    END $$;`);
    await admin.query(
      `ALTER ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB PASSWORD ${admin.escapeLiteral(APP_PASSWORD)}`,
    );
    // PostgreSQL 15 stopped granting CREATE on `public` to PUBLIC, and the store
    // runs its idempotent schema bootstrap on connect, as production does.
    await admin.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${role}`);

    // On a fresh database the app role creates, and so owns, every table. On a
    // database an earlier run bootstrapped as the admin, the tables belong to
    // another role, and the bootstrap's ALTER TABLE needs ownership. Membership
    // in the owner gives ownership privileges. SUPERUSER and BYPASSRLS are role
    // attributes, which membership never passes on. On PostgreSQL 16 and later
    // SET FALSE also stops the app role from a SET ROLE to the owner.
    const owners = (await admin.query(
      `SELECT DISTINCT pg_get_userbyid(o.owner) AS name FROM (
         SELECT 'pg_class'::regclass AS cls, oid, relowner AS owner FROM pg_class WHERE relnamespace = 'public'::regnamespace
         UNION ALL SELECT 'pg_proc'::regclass, oid, proowner FROM pg_proc WHERE pronamespace = 'public'::regnamespace
         -- An array type or a row type goes with its element type or its table.
         UNION ALL SELECT 'pg_type'::regclass, oid, typowner FROM pg_type
           WHERE typnamespace = 'public'::regnamespace AND typelem = 0 AND typrelid = 0
       ) o
       WHERE pg_get_userbyid(o.owner) <> $1
         -- Objects an extension created belong to the extension, and the store
         -- never alters them.
         AND NOT EXISTS (SELECT 1 FROM pg_depend d
                          WHERE d.classid = o.cls AND d.objid = o.oid AND d.deptype = 'e')`,
      [APP_ROLE],
    )).rows.map((r: { name: string }) => r.name);
    const option = me.version >= 160000 ? ' WITH INHERIT TRUE, SET FALSE' : '';
    for (const owner of owners) {
      await admin.query(`GRANT ${admin.escapeIdentifier(owner)} TO ${role}${option}`);
    }

    return withRole(given, APP_ROLE, APP_PASSWORD);
  } finally {
    await admin.end();
  }
}
