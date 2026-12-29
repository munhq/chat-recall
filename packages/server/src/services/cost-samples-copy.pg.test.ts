/**
 * The copy of request_cost and pool_stats, against a real Postgres and a real ClickHouse.
 *
 * Gated on DATABASE_URL and TEST_CLICKHOUSE_URL.
 */
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import pg from 'pg';
import { pgAdminUrl } from '@chat-recall/engine/test-support/pg-urls.js';
import { ensurePgSchema } from '@chat-recall/engine/core/store/pg-pool.js';
import { createControlPlane } from '@chat-recall/engine/core/store/control-plane.js';
import { clickhouseRows } from '../data/client-events.js';
import { copyCostSamples } from './cost-samples-copy.js';

const PG_URL = process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;
const CH_URL = process.env.TEST_CLICKHOUSE_URL;

(PG_URL && CH_URL ? describe : describe.skip)('the frozen sample tables go to ClickHouse', () => {
  let admin: pg.Pool;

  beforeAll(async () => {
    vi.stubEnv('CLICKHOUSE_URL', CH_URL!);
    await fetch(CH_URL!, { method: 'POST', body: 'DROP TABLE IF EXISTS events' });
    const made = await fetch(CH_URL!, {
      method: 'POST',
      body: `CREATE TABLE events (event_id String, event_time DateTime64(3, 'UTC'), name LowCardinality(String),
               user_id String, value Float64, properties String, received_at DateTime64(3, 'UTC') DEFAULT now64(3))
             ENGINE = MergeTree PARTITION BY toYYYYMM(event_time) ORDER BY (name, event_time, event_id)`,
    });
    expect(made.ok).toBe(true);
    await ensurePgSchema(PG_URL!);
    admin = new pg.Pool({ connectionString: pgAdminUrl() });
    // The tables of the old release: middleware/request-cost.ts made them at the start of the server.
    await admin.query(`
      CREATE TABLE request_cost (ts timestamptz NOT NULL DEFAULT now(), tenant text, rl_class text, route text, status int,
        wall_ms double precision, db_ms double precision, db_queries int);
      CREATE TABLE pool_stats (ts timestamptz NOT NULL DEFAULT now(), total int, idle int, waiting int);
      GRANT SELECT, DELETE ON request_cost, pool_stats TO PUBLIC;
      INSERT INTO request_cost SELECT '2026-11-01 23:59:59.999999+00'::timestamptz - g * interval '1 hour', 'team', 'ingest', '/api', 200, g + 0.25, 1, g
        FROM generate_series(0, 49) g;
      INSERT INTO request_cost SELECT '2026-11-02 12:00:00+00', NULL, 'read', '/x', 500, 1, 1, 1 FROM generate_series(1, 3);
      INSERT INTO pool_stats VALUES ('2026-11-02 00:00:00+00', 10, 4, 0);`);
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!admin) return;
    await admin.query('DROP TABLE request_cost, pool_stats');
    await admin.end();
  });

  test('each row has one event, also the equal rows, and a second pass sends only what is absent', async () => {
    // The worker holds 5 rows, so a day needs more than one read.
    expect(await copyCostSamples(undefined, 5)).toEqual([
      { table: 'request_cost', state: 'equal', copied: 53, days: 4, rows: 53, events: 53 },
      { table: 'pool_stats', state: 'equal', copied: 1, days: 1, rows: 1, events: 1 },
    ]);
    const [last] = await clickhouseRows(
      `SELECT toString(event_time) AS at, user_id, event_id, properties FROM events WHERE name = 'request.cost' AND JSONExtractInt(properties, 'db_queries') = 0`);
    expect(last.at).toBe('2026-11-01 23:59:59.999');
    expect(last.user_id).toBe('');
    expect(JSON.parse(String(last.properties))).toEqual({
      ts: Date.UTC(2026, 10, 2) * 1000 - 1, rl_class: 'ingest', route: '/api', status: 200, wall_ms: 0.25, db_ms: 1, db_queries: 0,
    });

    expect((await copyCostSamples())!.map((r) => r.copied)).toEqual([0, 0]);
    await fetch(CH_URL!, { method: 'POST', body: `ALTER TABLE events DELETE WHERE name = 'pool.stats' SETTINGS mutations_sync = 1` });
    expect((await copyCostSamples())!.map((r) => r.copied)).toEqual([0, 1]);

    // The column `tenant` holds a workspace, or the IP address of a request with none. Another value there gives the
    // same events with the same ids, and no column of an event has the value.
    const stored = async (): Promise<string[]> => (await clickhouseRows(
      `SELECT event_id, toString(event_time) AS at, name, user_id, value, properties FROM events ORDER BY event_id`)).map((r) => JSON.stringify(r));
    const withWorkspace = await stored();
    await admin.query(`UPDATE request_cost SET tenant = '203.0.113.7' WHERE tenant = 'team'`);
    await fetch(CH_URL!, { method: 'POST', body: 'TRUNCATE TABLE events' });
    expect((await copyCostSamples())!.map((r) => r.copied)).toEqual([53, 1]);
    const withAddress = await stored();
    expect(withAddress).toHaveLength(54);
    expect(withAddress).toEqual(withWorkspace);
    expect(withAddress.filter((e) => e.includes('team') || e.includes('203.0.113'))).toEqual([]);
    await admin.query(`UPDATE request_cost SET tenant = 'team' WHERE tenant = '203.0.113.7'`);

    // The erase of a workspace removes its rows here. The counts then stay equal for the copy, and it sends nothing.
    await admin.query(`INSERT INTO tenants (tenant, display_name, created_at) VALUES ('team', 'team', 0) ON CONFLICT DO NOTHING`);
    const cp = await createControlPlane({ backend: 'postgres', databaseUrl: PG_URL } as any);
    try { expect(await cp.deleteTenant('team')).toBe(true); } finally { await cp.close(); }
    expect((await admin.query(`SELECT count(*)::int AS n FROM request_cost WHERE tenant = 'team'`)).rows[0].n).toBe(0);
    expect((await admin.query(`SELECT count(*)::int AS n FROM request_cost`)).rows[0].n).toBe(3);
    const after = (await copyCostSamples())!;
    expect(after.map((r) => [r.state, r.copied])).toEqual([['equal', 0], ['equal', 0]]);

    // The second worker copies nothing while the lease of the first one is new.
    expect(await copyCostSamples(undefined, 5, 'another-worker')).toBeNull();
  }, 60_000);
});
