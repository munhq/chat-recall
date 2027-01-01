/**
 * The copy of client_events and the pages that count the events, against a real
 * Postgres and a real ClickHouse. The numbers of the pages must be the numbers
 * that the old table gives.
 *
 * Gated on DATABASE_URL and TEST_CLICKHOUSE_URL. test/pg-global-setup.ts sets both when
 * the environment does not.
 */
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import pg from 'pg';
import { pgAdminUrl } from '@chat-recall/engine/test-support/pg-urls.js';
import { ensurePgSchema, openPgPool } from '@chat-recall/engine/core/store/pg-pool.js';
import { clickhouseRows, deleteEvents, failureCounts, readDeviceStates, recentEvents, saveEvents } from '../data/client-events.js';
import { collectorTelemetryByDevice, fleetTelemetrySummary } from '../routes/fleet-health.js';
import { EVENTS_PER_KIND, reportAnswers } from '../data/report.js';
import { copyClientEvents } from './client-events-copy.js';

const PG_URL = process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;
const CH_URL = process.env.TEST_CLICKHOUSE_URL;
const HOUR = 3_600_000;

(PG_URL && CH_URL ? describe : describe.skip)('client_events goes to ClickHouse', () => {
  let admin: pg.Pool;
  const T = 'events_copy';
  const now = Date.now();
  const rows: Array<[string, number, string, string, string, Record<string, unknown>]> = [
    // tenant, ts, kind, tool, device, data
    [T, now - 2 * HOUR, 'collector_heartbeat', '', 'laptop', {}],
    [T, now - 2 * HOUR - 1, 'breaker_trip', '', 'laptop', { local: 1, failures: 4, errorClass: 'dns' }],
    [T, now - 2 * HOUR - 2, 'target_failure', '', 'laptop', { failures: 9, errorClass: 'dns' }],
    [T, now - 2 * HOUR - 3, 'breaker_trip', '', 'desktop', { errorClass: '' }],
    [T, now - 2 * HOUR - 4, 'oversized_session', 'codex', 'laptop', { mb: 117, dedupeKey: 'a' }],
    [T, now - 2 * HOUR - 5, 'oversized_session', 'codex', 'laptop', { mb: 90, dedupeKey: 'a' }],
    [T, now - 2 * HOUR - 6, 'oversized_session', 'codex', 'laptop', { mb: 90 }],
    ...Array.from({ length: 20 }, (_, i) =>
      [T, now - 3 * HOUR - i * 1000, 'sync_walk', '', 'laptop', { scanMs: 100 + i, rssPeakMb: 200 + i }] as [string, number, string, string, string, Record<string, unknown>]),
    // A good sync ends the failures before it. A sync that lost a target ends none.
    [T, now - 5 * HOUR, 'target_failure', '', 'tablet', { failures: 2, errorClass: 'timeout' }],
    [T, now - 5 * HOUR + 1, 'breaker_trip', '', 'tablet', { failures: 3, errorClass: 'dns' }],
    [T, now - 4 * HOUR, 'sync_walk', '', 'tablet', { scanMs: 100, failedTargets: 0, skippedTargets: 0 }],
    [T, now - 3 * HOUR, 'target_failure', '', 'tablet', { failures: 1, errorClass: 'dns' }],
    [T, now - 2 * HOUR - 7, 'sync_walk', '', 'tablet', { scanMs: 110, failedTargets: 1, skippedTargets: 0 }],
    [T, now - 2 * HOUR - 8, 'auto_update_failed', '', 'tablet', {}],
    // Out of the window of the page, in another month.
    [T, now - 40 * 24 * HOUR, 'breaker_trip', '', 'laptop', { errorClass: 'dns' }],
    // The workspace of this row was deleted, so `tenants` does not name it.
    ['events_deleted', now - 50 * 24 * HOUR, 'mcp_crash', '', 'old', {}],
  ];

  beforeAll(async () => {
    vi.stubEnv('CLICKHOUSE_URL', CH_URL!);
    vi.stubEnv('NATS_URL', 'nats://127.0.0.1:1');
    await clickhouseRows(`SELECT 1 AS x`);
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
    await admin.query(`DELETE FROM client_events`);
    await admin.query(`DELETE FROM tenant_settings WHERE tenant = '_server'`);
    await admin.query(`DELETE FROM device_state WHERE tenant = $1`, [T]);
    await admin.query(`INSERT INTO tenants (tenant, display_name, created_at) VALUES ($1, $1, 0) ON CONFLICT DO NOTHING`, [T]);
    for (const [tenant, ts, kind, tool, device, data] of rows) {
      await admin.query(
        `INSERT INTO client_events (tenant, ts, kind, tool, cli_version, os, device_id, message, data)
         VALUES ($1, $2, $3, $4, '1.2.3', 'linux', $5, $6, $7)`, [tenant, ts, kind, tool, device, 'a "quoted" line\n', data]);
    }
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!admin) return;
    await admin.query(`DELETE FROM client_events`);
    await admin.query(`DELETE FROM tenants WHERE tenant = $1`, [T]);
    await admin.query(`DELETE FROM tenant_settings WHERE tenant = '_server'`);
    await admin.query(`DELETE FROM device_state WHERE tenant = $1`, [T]);
    await admin.end();
  });

  test('the first pass writes down the newest row, and the next one copies each row one time', async () => {
    expect(await copyClientEvents({ now })).toEqual({ state: 'waiting' });
    expect(await copyClientEvents({ now: now + 60_000 })).toEqual({ state: 'waiting' });
    // Also the row of a deleted workspace.
    const r = await copyClientEvents({ now: now + 5 * 60_000 });
    expect(r).toMatchObject({ state: 'equal', copied: rows.length });
    expect((r as { days: Array<{ postgres: number }> }).days.reduce((n, d) => n + d.postgres, 0)).toBe(rows.length);
  });

  test('a later pass sends only the rows that ClickHouse does not have', async () => {
    await fetch(CH_URL!, { method: 'POST', body: `DELETE FROM events WHERE name = 'sync_walk'` });
    expect(await copyClientEvents({ now: now + 10 * 60_000 })).toEqual({ state: 'waiting' });
    expect(await copyClientEvents({ now: now + 2 * HOUR })).toMatchObject({ state: 'equal', copied: 22 });
  });

  test('the device page has the numbers of the rows', async () => {
    const byDevice = await collectorTelemetryByDevice(T);
    expect(byDevice.get('laptop')).toEqual({
      breakerTrips: 1, breakerTripsAllLocal: true, failuresByClass: { dns: 2 }, worstFailureStreak: 9,
      solvedFailures: null, updateFailures: [], oversizedSessions: 2, oversizedWorstMb: 117, rssPeakMb: 219, lastScanMs: 100,
      recentScanMs: [111, 110, 109, 108, 107, 106, 105, 104, 103, 102, 101, 100],
    });
    expect(byDevice.get('desktop')).toMatchObject({
      breakerTrips: 1, breakerTripsAllLocal: false, failuresByClass: { other: 1 }, rssPeakMb: null, lastScanMs: null,
    });
    expect(byDevice.get('tablet')).toMatchObject({
      breakerTrips: 0, failuresByClass: { dns: 1 }, worstFailureStreak: 1,
      solvedFailures: { count: 2, lastAt: now - 5 * HOUR + 1 },
      updateFailures: [{ version: '1.2.3', count: 1, lastAt: now - 2 * HOUR - 8, lastMessage: 'a "quoted" line\n' }],
    });
    // percentile_disc of 100, 100, 101..109, 110, 110, 111..119 gives 109 and 118.
    expect(await fleetTelemetrySummary(T)).toEqual({
      walks: 22, scanMsP50: 109, scanMsP95: 118, rssPeakMbMax: 219, versions: [{ version: '1.2.3', devices: 3 }],
    });
    expect((await collectorTelemetryByDevice('another')).size).toBe(0);
  });

  test('the metrics, the list and the state of the devices read the new stores', async () => {
    expect(await failureCounts(now - 24 * HOUR)).toEqual({ auto_update_failed: 1, breaker_trip: 3, target_failure: 3, oversized_session: 3 });
    const pool = await openPgPool();
    const [newest] = await recentEvents(pool, T, 1, null);
    expect(newest).toEqual({
      ts: now - 2 * HOUR, kind: 'collector_heartbeat', tool: '', cli_version: '1.2.3', os: 'linux',
      device_id: 'laptop', message: 'a "quoted" line\n', data: {},
    });
    const laptop = (await readDeviceStates(pool, T)).find((s) => s.deviceId === 'laptop');
    expect(laptop).toMatchObject({
      lastReportAt: now - 2 * HOUR, lastHeartbeatAt: now - 2 * HOUR,
      lastFailureAt: now - 2 * HOUR - 1, lastFailureKind: 'breaker_trip', lastFailureClass: 'dns',
    });
  });

  test('the report API gives the rows of the old table one time each, and no event of another writer', async () => {
    await fetch(CH_URL!, {
      method: 'POST',
      body: `INSERT INTO events (event_id, event_time, name, user_id, properties) VALUES
        ('request-1', now64(3), 'request.cost', '${T}', '{"ts": ${now}, "tool": "other", "os": "other"}')`,
    });
    const answers = reportAnswers();
    const all = async <Row>(read: (r: { after: string; limit: number; since: Date }) => Promise<{ rows: Row[]; next: string | null }>, since: Date, limit: number) => {
      const out: Row[] = [];
      for (let after: string | null = ''; after !== null;) {
        const page = await read({ after, limit, since });
        out.push(...page.rows);
        after = page.next;
      }
      return out;
    };
    for (const days of [2, 45, 60]) {
      const since = new Date(Date.now() - days * 24 * HOUR);
      const old = await admin.query(
        `SELECT id::text, tenant AS account, ts, kind, nullif(tool, '') AS tool, cli_version AS version, os, left(message, 500) AS message
           FROM client_events WHERE ts >= $1 ORDER BY ts DESC, id::text DESC`, [since.getTime()]);
      expect(old.rows.length).toBeGreaterThan(0);
      expect(old.rows.length).toBeLessThan(EVENTS_PER_KIND);
      const totals = await admin.query(
        `SELECT (to_timestamp(ts / 1000) AT TIME ZONE 'UTC')::date::text AS day, kind, count(*)::int AS events FROM client_events
          WHERE ts >= $1 GROUP BY 1, kind ORDER BY 1, kind COLLATE "C"`, [since.getTime()]);
      for (const limit of [1, 7, 500]) {
        expect(await all(answers.events!, since, limit))
          .toEqual(old.rows.map((r) => ({ ...r, ts: undefined, at: new Date(Number(r.ts)).toISOString() })));
        expect(await all(answers['event-totals']!, since, limit)).toEqual(totals.rows);
      }
    }
    await admin.query(`INSERT INTO agent_tokens (tenant, device_id, token_hash, created_at, last_seen_at) VALUES ($1, 'laptop', 'hidden-hash', 1, $2)
      ON CONFLICT DO NOTHING`, [T, now]);
    const accounts = await all(answers.accounts!, new Date(0), 1);
    expect(accounts.find((a) => a.id === T)).toEqual({
      id: T, name: T, email: null, created: '1970-01-01T00:00:00.000Z', source: null, campaign: null, country: null,
      sessions: 0, lastActive: new Date(now).toISOString(), installs: 1, lastTool: 'codex', lastOs: 'linux',
      plan: null, status: null, periodEnd: null,
    });
    expect(new Set(accounts.map((a) => a.id)).size).toBe(accounts.length);
    expect(JSON.stringify(accounts)).not.toContain('hidden-hash');
    await admin.query(`DELETE FROM agent_tokens WHERE tenant = $1`, [T]);
    await fetch(CH_URL!, { method: 'POST', body: `DELETE FROM events WHERE name = 'request.cost'` });
  });

  test('a delete takes the events of one workspace only', async () => {
    const pool = await openPgPool();
    expect(await deleteEvents(pool, T, 'sync_walk')).toBe(22);
    expect(await deleteEvents(pool, T)).toBe(rows.length - 23);
    expect(Number((await clickhouseRows('SELECT count() AS n FROM events'))[0].n)).toBe(1);
  });

  test('a saved report has a row, a state of its device and, from the stream or the copy, one event', async () => {
    const pool = await openPgPool();
    // No stream takes the event here, so the copy sends it.
    await saveEvents(pool, T, [{
      ts: now, kind: 'mcp_crash', tool: '', cli_version: '1.2.4', os: 'linux', device_id: 'laptop', message: '', data: { errorClass: 'oom' },
    }]).catch(() => undefined);
    expect((await readDeviceStates(pool, T)).find((s) => s.deviceId === 'laptop')).toMatchObject({ lastFailureKind: 'mcp_crash', cliVersion: '1.2.4' });
    await copyClientEvents({ now: now + 4 * HOUR });
    expect(await copyClientEvents({ now: now + 6 * HOUR })).toMatchObject({ state: 'equal', copied: 1 });
    expect(await failureCounts(now - 24 * HOUR)).toEqual({ mcp_crash: 1 });
  });
});
