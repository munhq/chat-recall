/**
 * The reports of the collectors: their events and the state of each device.
 *
 * An event goes to NATS JetStream. The event writer of the platform moves it to
 * the ClickHouse table `events`, and the pages count the events there. Postgres
 * holds one row for each device (`device_state`) with its last report, its last
 * heartbeat and its last failure, so a server with no ClickHouse keeps its
 * device page.
 *
 * The table `client_events` of Postgres gets each event too, because the cockpit
 * reads its rows there (munhq/chat-recall#77). The id of an event in ClickHouse is
 * `client_events-<id of the row>`, so each row has one event and the two stores
 * can be compared. No page of this server reads the table.
 *
 * The columns of an event in ClickHouse:
 *
 *   name        the kind of the report
 *   user_id     the workspace
 *   event_time  the time of the report, `storedTime(ts)`, for an event of the stream and for a copied row
 *   properties  ts, tool, cli_version, os, device_id, message, and `data` with the measurements
 *
 * ClickHouse has no row-level security here, so each query of a page names its
 * workspace in the parameter `tenant`.
 */
import { tenantQuery, tenantTx } from '@chat-recall/engine/core/store/pg-pool.js';
import { sendEvent } from './clients.js';

export interface ClientEvent {
  ts: number;
  kind: string;
  tool: string;
  cli_version: string;
  os: string;
  device_id: string;
  message: string;
  data: Record<string, number | boolean | string>;
}

/** The failures that `/metrics` counts. */
export const FLEET_FAILURE_KINDS = ['auto_update_failed', 'breaker_trip', 'target_failure', 'mcp_crash', 'oversized_session'];
const FAILURE_KINDS = new Set([...FLEET_FAILURE_KINDS, 'sync_error', 'auth_error', 'tool_error', 'index_failed']);
const HEARTBEAT = 'collector_heartbeat';

// ── ClickHouse ───────────────────────────────────────────────────────────────

const QUERY_TIMEOUT_MS = 10_000;

/** True when this server has the event stores. A server with Postgres only has none. */
export function eventStore(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env.CLICKHOUSE_URL?.trim() && !!env.NATS_URL?.trim();
}

async function clickhouse(
  query: string,
  options: { params?: Record<string, string | number>; body?: string; settings?: Record<string, string | number>; timeoutMs?: number } = {},
): Promise<string> {
  const url = new URL(process.env.CLICKHOUSE_URL!.trim());
  if (process.env.CLICKHOUSE_DATABASE) url.searchParams.set('database', process.env.CLICKHOUSE_DATABASE);
  // The server then sends the status after the whole result, so an error in the middle is an error here.
  url.searchParams.set('wait_end_of_query', '1');
  for (const [name, value] of Object.entries(options.params ?? {})) url.searchParams.set(`param_${name}`, String(value));
  for (const [name, value] of Object.entries(options.settings ?? {})) url.searchParams.set(name, String(value));
  if (options.body !== undefined) url.searchParams.set('query', query);
  const headers: Record<string, string> = {};
  if (process.env.CLICKHOUSE_USER) headers['X-ClickHouse-User'] = process.env.CLICKHOUSE_USER;
  if (process.env.CLICKHOUSE_PASSWORD) headers['X-ClickHouse-Key'] = process.env.CLICKHOUSE_PASSWORD;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: options.body ?? query,
    signal: AbortSignal.timeout(options.timeoutMs ?? QUERY_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`ClickHouse answered ${res.status}: ${text.slice(0, 300)}`);
  return text;
}

/** The rows of a query. ClickHouse writes a 64-bit number as a string. */
export async function clickhouseRows(
  query: string, params: Record<string, string | number> = {}, timeoutMs?: number,
): Promise<Array<Record<string, unknown>>> {
  const text = await clickhouse(`${query}\nFORMAT JSONEachRow`, { params, timeoutMs });
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

export interface StoredEvent { event_id: string; event_time: string; name: string; user_id: string; properties: string }

export async function clickhouseInsert(rows: StoredEvent[]): Promise<void> {
  if (!rows.length) return;
  await clickhouse('INSERT INTO events (event_id, event_time, name, user_id, properties) FORMAT JSONEachRow', {
    body: rows.map((r) => JSON.stringify(r)).join('\n'),
    settings: { date_time_input_format: 'best_effort' },
    timeoutMs: 60_000,
  });
}

/** The properties of an event, as the pages read them. */
export function eventProperties(e: ClientEvent): Record<string, unknown> {
  const { kind: _kind, ...properties } = e;
  return properties;
}

// ── Write ────────────────────────────────────────────────────────────────────

/** The id in ClickHouse of a row of `client_events`. */
export const EVENT_ID_PREFIX = 'client_events-';

/** A time outside these limits has no place in a month of the table, so it counts as 1970-01-01. */
export const MAX_TS = 4_102_444_800_000;

/**
 * The `event_time` of a report. The stream and the copy give the same time to one
 * row, so the event writer finds the copied row when the event arrives late.
 */
export function storedTime(ts: number): string {
  return new Date(ts >= 0 && ts < MAX_TS ? ts : 0).toISOString();
}

type SavedEvent = ClientEvent & { id: number };

/**
 * Send saved events to NATS, and give the number that the stream took. The copy
 * (services/client-events-copy.ts) sends the others later from their rows. A
 * server with no event store sends none.
 */
export async function publishEvents(tenant: string, events: SavedEvent[]): Promise<number> {
  if (!eventStore()) return 0;
  const sent = await Promise.all(events.map(({ id, ...e }) =>
    sendEvent(e.kind, { user_id: tenant, ...eventProperties(e) }, `${EVENT_ID_PREFIX}${id}`, storedTime(e.ts))));
  return sent.filter(Boolean).length;
}

/** Save the events and the state of their devices in one transaction, then send the events. */
export async function saveEvents(pool: any, tenant: string, events: ClientEvent[]): Promise<void> {
  const saved = await tenantTx(pool, tenant, async (client: any) => {
    const r = await client.query(
      `INSERT INTO client_events (tenant, ts, kind, tool, cli_version, os, device_id, message, data)
       SELECT $1, e.* FROM jsonb_to_recordset($2::jsonb)
         AS e(ts bigint, kind text, tool text, cli_version text, os text, device_id text, message text, data jsonb)
       RETURNING id, ts, kind, tool, cli_version, os, device_id, message, data`,
      [tenant, JSON.stringify(events)]);
    await mergeDeviceStates(client, tenant, events);
    return (r.rows as Array<Record<string, any>>).map((row) => ({ ...row, id: Number(row.id), ts: Number(row.ts) }) as SavedEvent);
  });
  await publishEvents(tenant, saved);
}

export interface DeviceStateRow {
  deviceId: string;
  lastReportAt: number;
  lastHeartbeatAt: number | null;
  lastFailureAt: number | null;
  lastFailureKind: string;
  lastFailureClass: string;
  cliVersion: string;
  os: string;
}

/** The state that a list of events gives to each device. */
export function deviceStates(events: ClientEvent[]): DeviceStateRow[] {
  const out = new Map<string, DeviceStateRow>();
  for (const e of [...events].sort((a, b) => a.ts - b.ts)) {
    if (!e.device_id) continue;
    const s = out.get(e.device_id) ?? {
      deviceId: e.device_id, lastReportAt: 0, lastHeartbeatAt: null, lastFailureAt: null,
      lastFailureKind: '', lastFailureClass: '', cliVersion: '', os: '',
    };
    s.lastReportAt = e.ts;
    s.cliVersion = e.cli_version || s.cliVersion;
    s.os = e.os || s.os;
    if (e.kind === HEARTBEAT) s.lastHeartbeatAt = e.ts;
    if (FAILURE_KINDS.has(e.kind)) {
      s.lastFailureAt = e.ts;
      s.lastFailureKind = e.kind;
      s.lastFailureClass = typeof e.data.errorClass === 'string' ? e.data.errorClass : '';
    }
    out.set(e.device_id, s);
  }
  return [...out.values()];
}

/** Keeps the newer of the two states, so events that arrive out of order change nothing. */
const MERGE_STATE = `
  ON CONFLICT (tenant, device_id) DO UPDATE SET
    cli_version = CASE WHEN excluded.last_report_at >= d.last_report_at AND excluded.cli_version <> '' THEN excluded.cli_version ELSE d.cli_version END,
    os = CASE WHEN excluded.last_report_at >= d.last_report_at AND excluded.os <> '' THEN excluded.os ELSE d.os END,
    last_report_at = GREATEST(d.last_report_at, excluded.last_report_at),
    last_heartbeat_at = GREATEST(d.last_heartbeat_at, excluded.last_heartbeat_at),
    last_failure_kind = CASE WHEN excluded.last_failure_at >= COALESCE(d.last_failure_at, 0) THEN excluded.last_failure_kind ELSE d.last_failure_kind END,
    last_failure_class = CASE WHEN excluded.last_failure_at >= COALESCE(d.last_failure_at, 0) THEN excluded.last_failure_class ELSE d.last_failure_class END,
    last_failure_at = GREATEST(d.last_failure_at, excluded.last_failure_at)`;

/** Merge the state of the devices of some events. `client` has the scope of the workspace. */
export async function mergeDeviceStates(client: any, tenant: string, events: ClientEvent[]): Promise<void> {
  const states = deviceStates(events);
  if (!states.length) return;
  await client.query(`
    INSERT INTO device_state AS d (tenant, device_id, last_report_at, last_heartbeat_at, last_failure_at,
                                   last_failure_kind, last_failure_class, cli_version, os)
    SELECT $1, x.* FROM jsonb_to_recordset($2::jsonb) AS x(
      "deviceId" text, "lastReportAt" bigint, "lastHeartbeatAt" bigint, "lastFailureAt" bigint,
      "lastFailureKind" text, "lastFailureClass" text, "cliVersion" text, os text)
    ${MERGE_STATE}`, [tenant, JSON.stringify(states)]);
}

/** Fill `device_state` for one workspace from the old table. `client` has the scope of the workspace. */
export async function seedDeviceStates(client: any, tenant: string): Promise<void> {
  await client.query(`
    INSERT INTO device_state AS d (tenant, device_id, last_report_at, last_heartbeat_at, last_failure_at,
                                   last_failure_kind, last_failure_class, cli_version, os)
    SELECT $1, device_id, max(ts), max(ts) FILTER (WHERE kind = $2), max(ts) FILTER (WHERE kind = ANY($3)),
           COALESCE((array_agg(kind ORDER BY ts DESC) FILTER (WHERE kind = ANY($3)))[1], ''),
           COALESCE((array_agg(COALESCE(data->>'errorClass', '') ORDER BY ts DESC) FILTER (WHERE kind = ANY($3)))[1], ''),
           COALESCE((array_agg(cli_version ORDER BY ts DESC) FILTER (WHERE cli_version <> ''))[1], ''),
           COALESCE((array_agg(os ORDER BY ts DESC) FILTER (WHERE os <> ''))[1], '')
      FROM client_events WHERE tenant = $1 AND device_id <> ''
     GROUP BY device_id
    ${MERGE_STATE}`, [tenant, HEARTBEAT, [...FAILURE_KINDS]]);
}

// ── Read ─────────────────────────────────────────────────────────────────────

export async function readDeviceStates(pool: any, tenant: string, opts: { lockTimeoutMs?: number } = {}): Promise<DeviceStateRow[]> {
  const r = await tenantQuery(pool, tenant, `
    SELECT device_id, last_report_at, last_heartbeat_at, last_failure_at, last_failure_kind, last_failure_class, cli_version, os
      FROM device_state WHERE tenant = $1`, [tenant], opts);
  const time = (v: unknown): number | null => (v == null ? null : Number(v));
  return (r.rows as Array<Record<string, unknown>>).map((s) => ({
    deviceId: String(s.device_id),
    lastReportAt: Number(s.last_report_at),
    lastHeartbeatAt: time(s.last_heartbeat_at),
    lastFailureAt: time(s.last_failure_at),
    lastFailureKind: String(s.last_failure_kind),
    lastFailureClass: String(s.last_failure_class),
    cliVersion: String(s.cli_version),
    os: String(s.os),
  }));
}

/** The newest events of a workspace. With no event store, the last failure or the last report of each device. */
export async function recentEvents(pool: any, tenant: string, limit: number, kind: string | null): Promise<ClientEvent[]> {
  if (!eventStore()) {
    return (await readDeviceStates(pool, tenant))
      .map((s): ClientEvent => {
        const failed = s.lastFailureAt != null;
        return {
          ts: s.lastFailureAt ?? s.lastReportAt,
          kind: failed ? s.lastFailureKind : 'last_report',
          tool: '', cli_version: s.cliVersion, os: s.os, device_id: s.deviceId, message: '',
          data: s.lastFailureClass ? { errorClass: s.lastFailureClass } : {},
        };
      })
      .filter((e) => !kind || e.kind === kind)
      .sort((a, b) => b.ts - a.ts)
      .slice(0, limit);
  }
  const rows = await clickhouseRows(`
    SELECT name, properties FROM events
     WHERE user_id = {tenant:String} ${kind ? 'AND name = {kind:String}' : ''}
     ORDER BY JSONExtractInt(properties, 'ts') DESC LIMIT {limit:UInt32}`, { tenant, limit, ...(kind ? { kind } : {}) });
  return rows.map((r) => {
    const p = JSON.parse(String(r.properties)) as Omit<ClientEvent, 'kind'>;
    return {
      ts: Number(p.ts), kind: String(r.name), tool: p.tool ?? '', cli_version: p.cli_version ?? '', os: p.os ?? '',
      device_id: p.device_id ?? '', message: p.message ?? '', data: p.data ?? {},
    };
  });
}

/** Delete the events of a workspace, or those of one kind, in each store. Gives the number of rows in Postgres. */
export async function deleteEvents(pool: any, tenant: string, kind?: string): Promise<number> {
  const r = await tenantQuery(pool, tenant,
    `DELETE FROM client_events WHERE tenant = $1${kind ? ' AND kind = $2' : ''}`, kind ? [tenant, kind] : [tenant]);
  const deleted = Number(r.rowCount ?? 0);
  if (!eventStore()) return deleted;
  const where = `user_id = {tenant:String}${kind ? ' AND name = {kind:String}' : ''}`;
  const params = { tenant, ...(kind ? { kind } : {}) };
  await clickhouse(`DELETE FROM events WHERE ${where}`, { params, timeoutMs: 60_000 });
  return deleted;
}

/** The failures of all workspaces since a time, by kind. */
export async function failureCounts(sinceMs: number): Promise<Record<string, number>> {
  const rows = await clickhouseRows(`
    SELECT name, count() AS n FROM events
     WHERE event_time > fromUnixTimestamp64Milli({since:Int64}) AND JSONExtractInt(properties, 'ts') > {since:Int64}
       AND name IN (${FLEET_FAILURE_KINDS.map((k) => `'${k}'`).join(', ')})
     GROUP BY name`, { since: sinceMs });
  return Object.fromEntries(rows.map((r) => [String(r.name), Number(r.n)]));
}
