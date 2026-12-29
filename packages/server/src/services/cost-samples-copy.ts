/**
 * Copy the two frozen sample tables `request_cost` and `pool_stats` to the
 * ClickHouse table `events` (munhq/chat-recall#76). Prometheus holds these
 * numbers now, and no code writes the tables.
 *
 * The tables have no key. The id of an event is `<table>-<hash of the row>-<n>`,
 * where n counts the equal rows, so each row has one event and a second pass
 * finds the same ids. A pass counts the rows of each day in the two stores and
 * sends the absent rows of the days that have fewer events than rows. No transaction is open while
 * ClickHouse stores the rows. The two workers share a lease, so one copies.
 */
import { createLogger } from '@chat-recall/engine/core/logger.js';
import { randomUUID } from 'node:crypto';
import { openPgPool, tenantTx } from '@chat-recall/engine/core/store/pg-pool.js';
import { clickhouseInsert, clickhouseRows, type StoredEvent } from '../data/client-events.js';

const log = createLogger('cost-samples-copy');
const BATCH = 10_000;
/** The events that the worker holds between a read and its inserts. */
const HELD = 20_000;

/** The settings of the server itself. No workspace has this name. */
const SERVER = '_server';
const LEASE = 'cost_samples_copy';
/** The name of this process in the lease. */
const WORKER = randomUUID();
/** Longer than one page: a request to ClickHouse ends after one minute. */
const LEASE_MS = 5 * 60 * 1000;

/** Take or renew the lease of the copy. False when another worker holds it. */
async function holdLease(pool: any, holder: string): Promise<boolean> {
  const now = Date.now();
  return tenantTx(pool, SERVER, async (client): Promise<boolean> => (await client.query(
    `INSERT INTO tenant_settings (tenant, key, value, updated_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      WHERE tenant_settings.value = excluded.value OR tenant_settings.updated_at < $5
     RETURNING key`, [SERVER, LEASE, holder, now, now - LEASE_MS])).rows.length > 0);
}

/**
 * The columns that go to ClickHouse. `request_cost` also has the column `tenant`, and
 * it stays in Postgres: with no workspace in the events, the erase of a workspace has
 * nothing to remove there (munhq/k3s-gpu#363).
 */
interface SampleTable { table: string; name: string; columns: string[] }

export const SAMPLE_TABLES: SampleTable[] = [
  { table: 'request_cost', name: 'request.cost', columns: ['rl_class', 'route', 'status', 'wall_ms', 'db_ms', 'db_queries'] },
  { table: 'pool_stats', name: 'pool.stats', columns: ['total', 'idle', 'waiting'] },
];

export interface SampleCopy { table: string; state: 'equal' | 'different' | 'stopped'; copied: number; days: number; rows: number; events: number }

type Days = Map<string, number>;

const daysOf = (rows: Array<Record<string, unknown>>): Days => new Map(rows.map((r) => [String(r.day), Number(r.n)]));

async function rowsByDay(pool: any, t: SampleTable): Promise<Days> {
  return daysOf((await pool.query(
    `SELECT to_char(ts AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*) AS n FROM ${t.table} GROUP BY 1 ORDER BY 1`)).rows);
}

async function eventsByDay(t: SampleTable): Promise<Days> {
  return daysOf(await clickhouseRows(
    `SELECT toString(toDate(event_time, 'UTC')) AS day, uniqExact(event_id) AS n FROM events
      WHERE startsWith(event_id, {prefix:String}) GROUP BY day`, { prefix: `${t.table}-` }, 60_000));
}

/** The events of a day that are not in `have`, up to `held` of them, from one short transaction. */
async function absentEvents(
  pool: any, t: SampleTable, day: string, have: Set<string>, held: number,
): Promise<{ events: StoredEvent[]; more: boolean }> {
  const micros = '(extract(epoch FROM ts) * 1000000)::bigint';
  const values = [micros, ...t.columns].join(', ');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `DECLARE samples NO SCROLL CURSOR FOR
       SELECT hash || '-' || row_number() OVER (PARTITION BY hash) AS id, s.*
         FROM (SELECT md5(jsonb_build_array(${values})::text) AS hash, ${micros} AS micros, ${t.columns.join(', ')}
                 FROM ${t.table}
                WHERE ts >= ('${day}'::date)::timestamp AT TIME ZONE 'UTC' AND ts < ('${day}'::date + 1)::timestamp AT TIME ZONE 'UTC') s`);
    const events: StoredEvent[] = [];
    for (;;) {
      const rows = (await client.query(`FETCH ${BATCH} FROM samples`)).rows as Array<Record<string, any>>;
      if (!rows.length) return { events, more: false };
      for (const { id, hash: _hash, micros: at, ...columns } of rows) {
        const event_id = `${t.table}-${id}`;
        if (have.has(event_id)) continue;
        events.push({
          event_id,
          event_time: new Date(Math.floor(Number(at) / 1000)).toISOString(),
          name: t.name,
          user_id: '',
          properties: JSON.stringify({ ts: Number(at), ...columns }),
        });
      }
      if (events.length >= held) return { events, more: true };
    }
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

async function copyDay(pool: any, t: SampleTable, day: string, held: number, go: () => Promise<boolean>): Promise<number> {
  const have = new Set((await clickhouseRows(
    `SELECT DISTINCT event_id FROM events
      WHERE startsWith(event_id, {prefix:String}) AND toDate(event_time, 'UTC') = toDate({day:String})`,
    { prefix: `${t.table}-`, day }, 60_000)).map((r) => String(r.event_id)));
  let copied = 0;
  while (await go()) {
    const { events, more } = await absentEvents(pool, t, day, have, held);
    for (let i = 0; i < events.length; i += BATCH) {
      if (!(await go())) return copied;
      const batch = events.slice(i, i + BATCH);
      await clickhouseInsert(batch);
      for (const e of batch) have.add(e.event_id);
      copied += batch.length;
    }
    if (!more) return copied;
  }
  return copied;
}

/** One pass over the tables that exist. Null when another worker copies. */
export async function copyCostSamples(signal?: AbortSignal, held = HELD, holder = WORKER): Promise<SampleCopy[] | null> {
  const pool = await openPgPool();
  let stopped = false;
  const go = async (): Promise<boolean> => {
    stopped ||= !!signal?.aborted || !(await holdLease(pool, holder));
    return !stopped;
  };
  if (!(await go())) return null;
  const out: SampleCopy[] = [];
  const present = new Map<string, boolean>((await pool.query(
    `SELECT n.name, row_security_active(c.oid) AS hidden FROM unnest($1::text[]) AS n(name) JOIN pg_class c ON c.oid = to_regclass(n.name)`,
    [SAMPLE_TABLES.map((t) => t.table)])).rows.map((r: { name: string; hidden: boolean }) => [r.name, r.hidden]));
  for (const t of SAMPLE_TABLES) {
    const hidden = present.get(t.table);
    if (hidden === undefined) continue;
    // With a row policy the counts hold a part of the rows, and they would look equal.
    if (hidden) throw new Error(`${t.table} has a row policy, so the copy cannot read each row`);
    const rows = await rowsByDay(pool, t);
    let events = await eventsByDay(t);
    // The erase of a workspace removes rows here, and their events hold no workspace. So a day can have more events.
    const differs = (): string[] => [...rows].filter(([day, n]) => (events.get(day) ?? 0) < n).map(([day]) => day);
    let copied = 0;
    for (const day of differs()) {
      if (stopped) break;
      copied += await copyDay(pool, t, day, held, go); // desk: allow Q-PERF-5 each query reads at most 10,000 rows, and a pass copies only the days that differ
    }
    if (copied) events = await eventsByDay(t);
    const sum = (days: Days): number => [...days.values()].reduce((a, b) => a + b, 0);
    const state = stopped ? 'stopped' : differs().length ? 'different' : 'equal';
    const result: SampleCopy = { table: t.table, state, copied, days: rows.size, rows: sum(rows), events: sum(events) };
    log.info(result, 'a frozen sample table: the rows in Postgres and the events in ClickHouse');
    out.push(result);
  }
  return out;
}
