/**
 * Compare `client_events` with ClickHouse, and send the rows that ClickHouse does
 * not have.
 *
 * The first pass fills `device_state` from the rows. A later pass copies each row
 * that has no event `client_events-<id>` in the table `events`: the rows from
 * before the event stream, and a row whose event the stream did not take. Then it
 * counts the rows of each day in the two stores and writes both numbers to the log.
 *
 * An event is on its way through NATS for some time after its row is saved. So a
 * pass writes down the newest id, and a later pass reads the rows up to that id.
 */
import { createLogger } from '@chat-recall/engine/core/logger.js';
import { openPgPool, tenantTx } from '@chat-recall/engine/core/store/pg-pool.js';
import { clickhouseInsert, clickhouseRows, EVENT_ID_PREFIX, eventProperties, eventStore, seedDeviceStates, type StoredEvent } from '../data/client-events.js';

const log = createLogger('client-events-copy');

/** The settings of the server itself. No workspace has this name. */
const SERVER = '_server';
const BATCH = 5000;
/** The time that an event has to arrive in ClickHouse. The first copy waits less, so the pages have the old rows soon. */
const ARRIVE_MS = 60 * 60 * 1000;
const FIRST_ARRIVE_MS = 4 * 60 * 1000;
const PROGRESS = 'client_events_copy';
/** A time outside these limits has no place in a month of the table, so it counts as 1970-01-01. */
const MAX_TS = 4_102_444_800_000;

export interface DayCount { day: string; postgres: number; clickhouse: number }

export type CopyResult =
  | { state: 'waiting' | 'no-table' | 'busy' | 'stopped' | 'seeded' }
  | { state: 'equal' | 'different'; copied: number; days: DayCount[] };

export function storedTime(ts: number): string {
  return new Date(ts >= 0 && ts < MAX_TS ? ts : 0).toISOString();
}

export function mergeDays(
  postgres: Array<{ day: string; n: unknown }>, clickhouse: Array<{ day: string; n: unknown }>,
): DayCount[] {
  const days = new Map<string, DayCount>();
  const at = (day: string): DayCount => {
    const d = days.get(day) ?? { day, postgres: 0, clickhouse: 0 };
    days.set(day, d);
    return d;
  };
  for (const r of postgres) at(r.day).postgres = Number(r.n);
  for (const r of clickhouse) at(r.day).clickhouse = Number(r.n);
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
}

/** The rows up to `upTo` are compared. The next pass reads up to `next`, which was the newest id at the time `nextAt`. */
interface Progress { upTo: number; next: number; nextAt: number }

async function setting(client: any, key: string): Promise<string | null> {
  return (await client.query('SELECT value FROM tenant_settings WHERE tenant = $1 AND key = $2', [SERVER, key])).rows[0]?.value ?? null;
}

async function saveSetting(client: any, key: string, value: string): Promise<void> {
  await client.query(
    `INSERT INTO tenant_settings (tenant, key, value, updated_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [SERVER, key, value, Date.now()],
  );
}

const EVENT_ROW = `toUInt64OrZero(substring(event_id, ${EVENT_ID_PREFIX.length + 1}))`;

async function countDays(client: any, upTo: number): Promise<DayCount[]> {
  const postgres = (await client.query(
    `SELECT to_char(to_timestamp(CASE WHEN ts >= 0 AND ts < $1 THEN ts ELSE 0 END / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
            count(*) AS n
       FROM client_events WHERE id <= $2 GROUP BY 1`, [MAX_TS, upTo])).rows;
  const clickhouse = await clickhouseRows(
    `WITH JSONExtractInt(properties, 'ts') AS ts
     SELECT toString(toDate(fromUnixTimestamp64Milli(if(ts >= 0 AND ts < ${MAX_TS}, ts, 0)), 'UTC')) AS day, count() AS n
       FROM events
      WHERE startsWith(event_id, '${EVENT_ID_PREFIX}') AND ${EVENT_ROW} <= {upTo:UInt64} GROUP BY day`, { upTo }, 60_000);
  return mergeDays(postgres, clickhouse as Array<{ day: string; n: unknown }>);
}

const equal = (days: DayCount[]): boolean => days.every((d) => d.postgres === d.clickhouse);

async function copyRows(client: any, upTo: number, signal?: AbortSignal): Promise<number> {
  let copied = 0;
  let after = 0;
  while (!signal?.aborted) {
    const rows = (await client.query(
      `SELECT id, tenant, ts, kind, tool, cli_version, os, device_id, message, data
         FROM client_events WHERE id > $1 AND id <= $2 ORDER BY id LIMIT ${BATCH}`, [after, upTo])).rows as Array<Record<string, any>>;
    if (!rows.length) break;
    const last = Number(rows[rows.length - 1].id);
    // A pass that stopped in the middle left a part of the rows, and the next pass sends the others only.
    const have = new Set((await clickhouseRows(
      `SELECT event_id FROM events
        WHERE startsWith(event_id, '${EVENT_ID_PREFIX}')
          AND ${EVENT_ROW} BETWEEN {first:UInt64} AND {last:UInt64}`,
      { first: Number(rows[0].id), last }, 60_000)).map((r) => String(r.event_id)));
    const missing = rows.map(({ id, tenant, ...event }): StoredEvent => ({
      event_id: `${EVENT_ID_PREFIX}${id}`,
      event_time: storedTime(Number(event.ts)),
      name: event.kind,
      user_id: tenant,
      properties: JSON.stringify(eventProperties(event as Parameters<typeof eventProperties>[0])),
    })).filter((r) => !have.has(r.event_id));
    await clickhouseInsert(missing);
    copied += missing.length;
    after = last;
  }
  return copied;
}

/** One pass. A second worker gives `busy`, because the pass holds a lock of Postgres. */
export async function copyClientEvents(options: { signal?: AbortSignal; now?: number } = {}): Promise<CopyResult> {
  const pool = await openPgPool();
  const now = options.now ?? Date.now();
  return tenantTx(pool, SERVER, async (client): Promise<CopyResult> => {
    if (!(await client.query(`SELECT to_regclass('client_events') AS t`)).rows[0].t) return { state: 'no-table' };
    if (!(await client.query(`SELECT pg_try_advisory_xact_lock(hashtext('client-events-copy')) AS got`)).rows[0].got) {
      return { state: 'busy' };
    }
    // The policy copy_read_all of the schema reads this setting.
    await client.query(`SELECT set_config('app.copy_client_events', 'on', true)`);
    // Without the policy the counts hold the rows of one workspace only, and they would look equal.
    const readsAll = (await client.query(
      `SELECT NOT row_security_active('client_events')
              OR EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'client_events' AND policyname = 'copy_read_all') AS ok`)).rows[0].ok;
    if (!readsAll) throw new Error('client_events has no policy copy_read_all, so the copy cannot read each workspace');

    if (!(await setting(client, 'device_state_seeded'))) {
      const tenants = (await client.query(
        `SELECT DISTINCT e.tenant FROM client_events e
          WHERE e.tenant = 'default' OR EXISTS (SELECT 1 FROM tenants t WHERE t.tenant = e.tenant)`)).rows as Array<{ tenant: string }>;
      for (const { tenant } of tenants) {
        await client.query(`SELECT set_config('app.tenant', $1, true)`, [tenant]); // desk: allow Q-PERF-5 the loop is over tenants, it runs one time, and the row rules of the database permit the rows of one tenant
        await seedDeviceStates(client, tenant); // desk: allow Q-PERF-5 the loop is over tenants, it runs one time, and the row rules of the database permit the rows of one tenant
      }
      await saveSetting(client, 'device_state_seeded', String(tenants.length));
    }
    if (!eventStore()) return { state: 'seeded' };

    const newest = Number((await client.query('SELECT max(id) AS id FROM client_events')).rows[0].id ?? 0);
    const saved = await setting(client, PROGRESS);
    const progress = saved ? JSON.parse(saved) as Progress : null;
    if (!progress) {
      await saveSetting(client, PROGRESS, JSON.stringify({ upTo: 0, next: newest, nextAt: now } satisfies Progress));
      return { state: 'waiting' };
    }
    if (now - progress.nextAt < (progress.upTo ? ARRIVE_MS : FIRST_ARRIVE_MS)) return { state: 'waiting' };

    const upTo = progress.next;
    let days = await countDays(client, upTo);
    let copied = 0;
    if (!equal(days)) {
      copied = await copyRows(client, upTo, options.signal);
      if (options.signal?.aborted) return { state: 'stopped' };
      days = await countDays(client, upTo);
    }
    const state = equal(days) ? 'equal' : 'different';
    await saveSetting(client, PROGRESS, JSON.stringify({ upTo, next: newest, nextAt: now } satisfies Progress));
    log.info({ state, copied, upTo, days }, 'client_events: the number of rows of each day in Postgres and in ClickHouse');
    return { state, copied, days };
  });
}
