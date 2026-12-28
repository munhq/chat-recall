/**
 * The fleet counts of /metrics, from the rows of `device_state` in a real Postgres.
 *
 * The route catches an error of this read, because a diagnosis panel must never
 * void a scrape that also carries the gauges which page. So a query that fails
 * gives zeros and one warn line, and only a real run shows it.
 *
 * Gated on DATABASE_URL.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { ensurePgSchema, openPgPool, tenantQuery, tenantTx } from '@chat-recall/engine/core/store/pg-pool.js';
import { mergeDeviceStates, readDeviceStates, type ClientEvent } from '../data/client-events.js';
import { collectFleetHealth } from './metrics.js';

const PG_URL = process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;

// The two devices report under different tenants. device_state is RLS-scoped
// by tenant, so the read must run inside each one and add them up.
const TENANTS = ['fleet_one', 'fleet_two'];

(PG_URL ? describe : describe.skip)('the fleet counts', () => {
  let pool: any;
  const now = Date.now();
  const event = (o: Partial<ClientEvent>): ClientEvent => ({
    ts: now, kind: 'sync_walk', tool: '', cli_version: '1.2.3', os: 'linux', device_id: 'laptop', message: '', data: {}, ...o,
  });
  const save = (tenant: string, events: ClientEvent[]) =>
    tenantTx(pool, tenant, (client: any) => mergeDeviceStates(client, tenant, events));
  const clean = async () => {
    for (const t of TENANTS) await tenantQuery(pool, t, 'DELETE FROM device_state WHERE tenant = $1', [t]);
  };

  beforeAll(async () => {
    await ensurePgSchema(PG_URL!);
    pool = await openPgPool();
    await clean();
    await save('fleet_one', [
      event({ ts: now - 60_000, kind: 'collector_heartbeat' }),
      event({ ts: now - 60_000, kind: 'breaker_trip', data: { errorClass: 'dns' } }),
    ]);
    // The last beat was 3 hours ago, against a rule of 30 minutes.
    await save('fleet_two', [event({ ts: now - 3 * 3_600_000, kind: 'collector_heartbeat', device_id: 'desktop' })]);
  }, 30000);

  afterAll(async () => { if (pool) await clean(); });

  test('the active, the stale and the failed devices of all tenants add up', async () => {
    expect(await collectFleetHealth(pool, TENANTS)).toEqual({ failures: { breaker_trip: 1 }, active: 2, stale: 1 });
  });

  test('an older report changes nothing, and a newer one keeps the last failure', async () => {
    await save('fleet_one', [event({ ts: now - 3_600_000, kind: 'sync_error', cli_version: '1.0.0' })]);
    await save('fleet_one', [event({ ts: now, cli_version: '1.2.4' })]);
    expect(await readDeviceStates(pool, 'fleet_one')).toEqual([{
      deviceId: 'laptop', lastReportAt: now, lastHeartbeatAt: now - 60_000, lastFailureAt: now - 60_000,
      lastFailureKind: 'breaker_trip', lastFailureClass: 'dns', cliVersion: '1.2.4', os: 'linux',
    }]);
  });
});
