/**
 * The answers of the report API (`@munhq/product-kit/report`): what the dashboard of the operator shows about this
 * product. Each answer covers all workspaces and holds named fields only.
 *
 * The accounts and the messages come from Postgres. The events of the collectors come from ClickHouse. Its table
 * `events` holds the events of other writers too, so each query keeps the ids that begin with `client_events-`. The
 * time of an event is `event_time`, which `storedTime` makes from its property `ts`. A query finds its rows with the
 * columns of the sorting key, and it reads the JSON of these rows only: on 2027-01-01 the JSON of 90 days took more
 * than the 10 s of a query.
 */
import { openPgPoolRo } from '@chat-recall/engine/core/store/pg-pool.js';
import type { ReportAnswers } from '@munhq/product-kit/report';
import { clickhouseRows, eventStore, EVENT_ID_PREFIX, MAX_TS } from './client-events.js';

const MESSAGE_CHARS = 500;
/** The newest events of each workspace and kind that an answer holds. A heartbeat arrives every few minutes. */
export const EVENTS_PER_KIND = 200;
/** The newest events of each workspace and kind that name the last tool and the last operating system. */
const CLIENT_EVENTS = 20;
/** The window when the caller gives no `since`. */
const DEFAULT_WINDOW_MS = 2 * 86_400_000;

const OURS = `startsWith(event_id, '${EVENT_ID_PREFIX}')`;
const AT = 'toUnixTimestamp64Milli(toDateTime64(event_time, 3))';
const KEY = 'name, event_time, event_id';
const text = (name: string): string => `JSONExtractString(properties, '${name}')`;
const SINCE = `${OURS} AND event_time >= fromUnixTimestamp64Milli({since:Int64})`;

const iso = (ms: unknown): string => new Date(Number(ms)).toISOString();
const isoOrNull = (ms: unknown): string | null => (ms === null || ms === undefined ? null : iso(ms));
const orNull = (value: unknown): string | null => (value === null || value === undefined || value === '' ? null : String(value));
const sinceOf = (since: Date | null): number => since?.getTime() ?? Date.now() - DEFAULT_WINDOW_MS;

/** The days that the disk of ClickHouse holds. The older months are in the object store, where one query took 8.3 s. */
const DISK_DAYS = 30;

/**
 * The last tool and the last operating system of each workspace, from its newest events of each kind in DISK_DAYS. A
 * workspace with no event in this time has neither, and the dashboard keeps the values that it has.
 */
async function lastClients(): Promise<Map<string, { tool: string; os: string }>> {
  if (!eventStore()) return new Map();
  const rows = await clickhouseRows(`
    SELECT user_id AS account, argMaxIf(tool, at, tool <> '') AS lastTool, argMaxIf(os, at, os <> '') AS lastOs
      FROM (SELECT user_id, ${AT} AS at, ${text('tool')} AS tool, ${text('os')} AS os FROM events
             WHERE (${KEY}) IN (
               SELECT ${KEY} FROM events WHERE ${SINCE} ORDER BY event_time DESC LIMIT ${CLIENT_EVENTS} BY user_id, name))
     GROUP BY account`, { since: Date.now() - DISK_DAYS * 86_400_000 });
  return new Map(rows.map((r) => [String(r.account), { tool: String(r.lastTool), os: String(r.lastOs) }]));
}

const accounts: ReportAnswers['accounts'] = async ({ after, limit }) => {
  const pool = await openPgPoolRo();
  const { rows } = await pool.query(
    `SELECT t.tenant AS id, t.display_name AS name,
            (SELECT m.email FROM memberships m
              WHERE m.team_slug = t.tenant AND m.role = 'owner' AND m.email IS NOT NULL
              ORDER BY m.created_at LIMIT 1)                       AS email,
            t.created_at AS created, t.signup_source AS source, t.signup_campaign AS campaign, t.signup_country AS country,
            (SELECT count(*)::int FROM agent_tokens a
              WHERE a.tenant = t.tenant AND a.revoked_at IS NULL)  AS installs,
            (SELECT max(a.last_seen_at) FROM agent_tokens a WHERE a.tenant = t.tenant) AS "lastActive",
            e.plan, e.status, e.current_period_end AS "periodEnd"
       FROM tenants t
       LEFT JOIN entitlements e ON e.tenant = t.tenant
      WHERE t.tenant > $1
      ORDER BY t.tenant
      LIMIT $2`, [after, limit + 1]);
  const page = rows.slice(0, limit);
  const clients = page.length ? await lastClients() : new Map<string, { tool: string; os: string }>();
  return {
    rows: page.map((r: Record<string, unknown>) => ({
      id: String(r.id), name: orNull(r.name), email: orNull(r.email), created: iso(r.created),
      source: orNull(r.source), campaign: orNull(r.campaign), country: orNull(r.country),
      // A sync is the visit of this product. The product events count the syncs.
      sessions: 0, lastActive: isoOrNull(r.lastActive), installs: Number(r.installs),
      lastTool: orNull(clients.get(String(r.id))?.tool), lastOs: orNull(clients.get(String(r.id))?.os),
      plan: orNull(r.plan), status: orNull(r.status), periodEnd: isoOrNull(r.periodEnd),
    })),
    next: rows.length > limit ? String(page.at(-1).id) : null,
  };
};

const feedback: ReportAnswers['feedback'] = async ({ after, limit, since }) => {
  const pool = await openPgPoolRo();
  const { rows } = await pool.query(
    `SELECT id, created_at, source, email, message, mailed
       FROM feedback
      WHERE id > $1 AND created_at >= $2
      ORDER BY id
      LIMIT $3`, [/^\d{1,18}$/.test(after) ? after : 0, sinceOf(since), limit + 1]);
  const page = rows.slice(0, limit);
  return {
    rows: page.map((r: Record<string, unknown>) => ({
      id: String(r.id), at: iso(r.created_at), source: String(r.source), email: orNull(r.email),
      message: String(r.message), mailed: r.mailed === true,
    })),
    next: rows.length > limit ? String(page.at(-1).id) : null,
  };
};

/** The cursor of `events`: the time and the id of the last event of a page. */
function eventCursor(after: string): [at: number, id: string] {
  const [, at, id] = /^(\d{1,13}):(.{1,100})$/.exec(after) ?? [];
  return at && id ? [Number(at), id] : [MAX_TS, ''];
}

/** The newest events first, at most EVENTS_PER_KIND of each workspace and kind. */
const events: NonNullable<ReportAnswers['events']> = async ({ after, limit, since }) => {
  const [at, id] = eventCursor(after);
  const rows = await clickhouseRows(`
    SELECT substring(event_id, ${EVENT_ID_PREFIX.length + 1}) AS id, user_id AS account, ${AT} AS at, name AS kind,
           ${text('tool')} AS tool, ${text('cli_version')} AS version, ${text('os')} AS os,
           substringUTF8(${text('message')}, 1, ${MESSAGE_CHARS}) AS message
      FROM events
     WHERE ${SINCE} AND (${KEY}) IN (
       SELECT ${KEY} FROM (
         SELECT ${KEY}, user_id FROM events WHERE ${SINCE}
          ORDER BY event_time DESC, event_id DESC
          LIMIT ${EVENTS_PER_KIND} BY user_id, name)
        WHERE (${AT}, substring(event_id, ${EVENT_ID_PREFIX.length + 1})) < ({at:Int64}, {id:String})
        ORDER BY event_time DESC, event_id DESC
        LIMIT {limit:UInt32})
     ORDER BY at DESC, id DESC`, { since: sinceOf(since), at, id, limit: limit + 1 });
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    rows: page.map((r) => ({
      id: String(r.id), at: iso(r.at), account: orNull(r.account), kind: String(r.kind),
      tool: orNull(r.tool), version: orNull(r.version), os: orNull(r.os), message: orNull(r.message),
    })),
    next: rows.length > limit && last ? `${String(last.at)}:${String(last.id)}` : null,
  };
};

/** The number of events of each day (UTC) and kind. The cursor is the day and the kind of the last row. */
const eventTotals: NonNullable<ReportAnswers['event-totals']> = async ({ after, limit, since }) => {
  const [, day = '', kind = ''] = /^(\d{4}-\d{2}-\d{2}):(.{1,200})$/.exec(after) ?? [];
  const rows = await clickhouseRows(`
    SELECT toString(toDate(event_time, 'UTC')) AS day, toString(name) AS kind, count() AS n
      FROM events WHERE ${SINCE}
     GROUP BY day, kind
    HAVING (day, kind) > ({day:String}, {kind:String})
     ORDER BY day, kind
     LIMIT {limit:UInt32}`, { since: sinceOf(since), day, kind, limit: limit + 1 });
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    rows: page.map((r) => ({ day: String(r.day), kind: String(r.kind), events: Number(r.n) })),
    next: rows.length > limit && last ? `${String(last.day)}:${String(last.kind)}` : null,
  };
};

/** A server with no event store has no answer for the events. */
export const reportAnswers = (): ReportAnswers =>
  (eventStore() ? { accounts, feedback, events, 'event-totals': eventTotals } : { accounts, feedback });
