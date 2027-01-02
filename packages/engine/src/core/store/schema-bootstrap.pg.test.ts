/**
 * A boot with no schema change runs no DDL.
 *
 * Every boot ran all of PG_SCHEMA, and an ALTER TABLE that changes nothing
 * still takes AccessExclusiveLock. During a rollout the outgoing pods still
 * ingest syncs, and one sync lost a deadlock to the boot DDL: 40P01 between a
 * RowExclusiveLock on session_metadata and an AccessExclusiveLock on
 * raw_sessions.
 */
import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';
import pg from 'pg';
import { ensurePgSchema, closePgPools, schemaHash } from './pg-pool.js';
import { PG_SCHEMA } from './pg-schema.js';
import { pgTestUrl } from '../../test-support/pg-urls.js';

const PG_URL = pgTestUrl();

(PG_URL ? describe : describe.skip)('schema bootstrap (postgres)', () => {
  let client: pg.Client;

  beforeAll(async () => {
    await ensurePgSchema(PG_URL);
    client = new pg.Client({ connectionString: PG_URL });
    await client.connect();
  });

  afterAll(async () => {
    await client?.end();
    await closePgPools();
  });

  test('the applied schema hash is recorded', async () => {
    const r = await client.query('SELECT schema_hash FROM schema_bootstrap WHERE id = 1');
    expect(r.rows[0].schema_hash).toBe(schemaHash(PG_SCHEMA));
  });

  test('THE FAILURE: a boot with the current schema takes no lock that a sync holds', async () => {
    await closePgPools(); // a new process: nothing memoised
    const sent: string[] = [];
    const query = pg.Client.prototype.query;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const [first] = args as [string | { text?: string }];
      sent.push(typeof first === 'string' ? first : first?.text ?? '');
      return (query as (...a: unknown[]) => unknown).apply(this, args);
    } as never);
    try {
      await ensurePgSchema(PG_URL);
    } finally {
      spy.mockRestore();
    }
    // A read takes AccessShareLock, which a writer never waits for, and SET takes none. Each DDL statement and LOCK TABLE takes a stronger one.
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.filter((text) => !/^\s*(SELECT|SET)\b/i.test(text))).toEqual([]);
  });

  test('a changed or missing hash applies the schema again', async () => {
    await client.query("UPDATE schema_bootstrap SET schema_hash = 'stale' WHERE id = 1");
    await closePgPools();
    await ensurePgSchema(PG_URL);
    const r = await client.query('SELECT schema_hash FROM schema_bootstrap WHERE id = 1');
    expect(r.rows[0].schema_hash).toBe(schemaHash(PG_SCHEMA));
  });

  test('THE FAILURE: a boot with the current schema does not wait for the start lock of another session', async () => {
    await client.query('SELECT pg_advisory_lock(8246113001)');
    try {
      await closePgPools();
      const started = Date.now();
      await ensurePgSchema(PG_URL);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await client.query('SELECT pg_advisory_unlock(8246113001)');
    }
  });

  test('a changed schema goes over the direct address, and a current one does not need it', async () => {
    const before = process.env.CHAT_RECALL_DDL_DATABASE_URL;
    process.env.CHAT_RECALL_DDL_DATABASE_URL = 'postgres://nobody@127.0.0.1:1/none';
    try {
      await closePgPools();
      await ensurePgSchema(PG_URL);
      await client.query("UPDATE schema_bootstrap SET schema_hash = 'stale' WHERE id = 1");
      await closePgPools();
      await expect(ensurePgSchema(PG_URL)).rejects.toThrow(/ECONNREFUSED/);
    } finally {
      if (before === undefined) delete process.env.CHAT_RECALL_DDL_DATABASE_URL;
      else process.env.CHAT_RECALL_DDL_DATABASE_URL = before;
      await closePgPools();
      await ensurePgSchema(PG_URL);
    }
  });
});
