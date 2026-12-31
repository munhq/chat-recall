/**
 * The table `token_usage`: the tokens of each hour, session, account, tool, model and device.
 * One row holds all buckets of a device and a UTC day, so the page reads a month from a few pages.
 */
import { openPgPool, tenantQuery, tenantTx } from '@chat-recall/engine/core/store/pg-pool.js';
import type { UsageBucket, UsageOrigin } from '@chat-recall/engine/core/usage/types.js';

const MAX_BUCKETS = 5000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const ORIGINS: readonly unknown[] = ['', 'person', 'subagent', 'script'] satisfies UsageOrigin[];
const COUNTS = ['replies', 'input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'] as const;

export interface UsageUpload { version: number; buckets: UsageBucket[] }

/** The upload of a device, or null when a part of it is not valid. */
export function parseUsageUpload(body: unknown): UsageUpload | null {
  const { version, buckets } = (body ?? {}) as { version?: unknown; buckets?: unknown };
  if (!Number.isInteger(version) || (version as number) < 1 || (version as number) > 1_000_000) return null;
  if (!Array.isArray(buckets) || buckets.length > MAX_BUCKETS) return null;
  const latest = Date.now() + 24 * HOUR_MS;
  const seen = new Set<string>();
  const out: UsageBucket[] = [];
  for (const raw of buckets) {
    if (!raw || typeof raw !== 'object') return null;
    const b = raw as Record<string, unknown>;
    if (!Number.isInteger(b.hour) || (b.hour as number) <= 0 || (b.hour as number) > latest || (b.hour as number) % HOUR_MS !== 0) return null;
    if (![b.accountId, b.account, b.tool, b.session, b.provider, b.model].every((v) => typeof v === 'string' && v.length <= 200 && !v.includes('\0'))) return null;
    if (b.tool === '' || !ORIGINS.includes(b.origin)) return null;
    if (!COUNTS.every((k) => Number.isSafeInteger(b[k]) && (b[k] as number) >= 0)) return null;
    // Two rows with one key would make the upsert fail for the whole report.
    const key = JSON.stringify([b.hour, b.tool, b.accountId, b.session, b.origin, b.provider, b.model]);
    if (seen.has(key)) return null;
    seen.add(key);
    out.push(raw as UsageBucket);
  }
  return { version: version as number, buckets: out };
}

/** A bucket in the table, with the version of the counter that made it. */
type StoredBucket = UsageBucket & { version: number };
const TEXTS = ['accountId', 'account', 'tool', 'session', 'origin', 'provider', 'model'] as const;

/** The buckets of a day as text: each name once, and one list of numbers for each bucket. */
export function packDay(day: number, buckets: StoredBucket[]): string {
  const names: string[] = [];
  const at = new Map<string, number>();
  const ref = (name: string) => {
    let i = at.get(name);
    if (i === undefined) { i = names.push(name) - 1; at.set(name, i); }
    return i;
  };
  const rows = buckets.map((b) => [(b.hour - day) / HOUR_MS, ...TEXTS.map((k) => ref(b[k])), ...COUNTS.map((k) => b[k]), b.version]);
  return JSON.stringify({ names, rows });
}

export function unpackDay(day: number, text: string): StoredBucket[] {
  const { names, rows } = JSON.parse(text) as { names: string[]; rows: number[][] };
  return rows.map((r) => ({
    hour: day + r[0] * HOUR_MS,
    accountId: names[r[1]], account: names[r[2]], tool: names[r[3]] as UsageBucket['tool'], session: names[r[4]],
    origin: names[r[5]] as UsageOrigin, provider: names[r[6]], model: names[r[7]],
    replies: r[8], input: r[9], output: r[10], cacheRead: r[11], cacheWrite: r[12], reasoning: r[13], version: r[14],
  }));
}

const sizeOf = (b: { input: number; output: number; cacheRead: number; cacheWrite: number }) => b.input + b.output + b.cacheRead + b.cacheWrite;

/**
 * Put the reported buckets into the stored ones. A report holds the full value of an
 * hour, so it replaces the stored one. A lower value replaces it only from a newer
 * version of the counter: a tool deletes old transcripts, and the hours of those stay.
 * Returns null when nothing changes.
 */
export function mergeDay(stored: StoredBucket[], reported: StoredBucket[]): StoredBucket[] | null {
  const keyOf = (b: UsageBucket) => JSON.stringify([b.hour, b.tool, b.accountId, b.session, b.origin, b.provider, b.model]);
  const all = new Map(stored.map((b) => [keyOf(b), b]));
  let changed = false;
  for (const b of reported) {
    const old = all.get(keyOf(b));
    if (old && !(b.version > old.version || (b.version === old.version && sizeOf(b) > sizeOf(old)))) continue;
    all.set(keyOf(b), b);
    changed = true;
  }
  return changed ? [...all.values()] : null;
}

/** Store the hours of a device. Two reports of one device wait for each other. */
export async function writeUsage(tenant: string, from: { deviceId: string; authorSub: string }, upload: UsageUpload): Promise<void> {
  if (upload.buckets.length === 0) return;
  const days = new Map<number, StoredBucket[]>();
  for (const b of upload.buckets) {
    const day = Math.floor(b.hour / DAY_MS) * DAY_MS;
    let list = days.get(day);
    if (!list) days.set(day, list = []);
    list.push({ ...b, version: upload.version });
  }
  const key = [tenant, from.authorSub, from.deviceId];
  await tenantTx(await openPgPool(), tenant, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(['token_usage', ...key])]);
    const old = await client.query(
      'SELECT day, buckets FROM token_usage WHERE tenant = $1 AND author_sub = $2 AND device_id = $3 AND day = ANY($4::bigint[])', [...key, [...days.keys()]]);
    const stored = new Map((old.rows as Array<{ day: string; buckets: string }>).map((r) => [Number(r.day), r.buckets]));
    const changed: Array<{ day: number; buckets: string }> = [];
    for (const [day, reported] of days) {
      const text = stored.get(day);
      const merged = mergeDay(text === undefined ? [] : unpackDay(day, text), reported);
      if (merged) changed.push({ day, buckets: packDay(day, merged) });
    }
    if (changed.length === 0) return;
    await client.query(`
      INSERT INTO token_usage (tenant, author_sub, device_id, day, buckets)
      SELECT $1, $2, $3, x.day, x.buckets FROM unnest($4::bigint[], $5::text[]) AS x(day, buckets)
      ON CONFLICT (tenant, author_sub, device_id, day) DO UPDATE SET buckets = excluded.buckets`,
    [...key, changed.map((c) => c.day), changed.map((c) => c.buckets)]);
  });
}

export type DeviceBucket = UsageBucket & { device: string };

/** The buckets from `from` up to `to`. The viewer of the request decides the devices. */
export async function readBuckets(tenant: string, from: number, to: number): Promise<DeviceBucket[]> {
  const r = await tenantQuery(await openPgPool(), tenant,
    'SELECT device_id, day, buckets FROM token_usage WHERE tenant = $1 AND day > $2 AND day < $3 ORDER BY day', [tenant, from - DAY_MS, to]);
  const out: DeviceBucket[] = [];
  for (const row of r.rows as Array<{ device_id: string; day: string; buckets: string }>) {
    for (const b of unpackDay(Number(row.day), row.buckets)) {
      if (b.hour >= from && b.hour < to) out.push({ ...b, device: row.device_id });
    }
  }
  return out;
}

export interface SessionInfo { title: string; project: string }

/** The title and the project of the sessions that the viewer can open. */
export async function describeSessions(tenant: string, ids: string[]): Promise<Map<string, SessionInfo>> {
  if (ids.length === 0) return new Map();
  const r = await tenantQuery(await openPgPool(), tenant, `
    SELECT m.id, coalesce(nullif(m.project_id, ''), m.project_path) AS project,
           left(coalesce(nullif(s.user_title, ''), nullif(s.tool_title, ''), nullif(s.first_prompt, ''), m.title), 160) AS title
      FROM memory_metadata m LEFT JOIN session_metadata s ON s.tenant = $1 AND s.session_id = m.id
     WHERE m.tenant = $1 AND m.source_type = 'session' AND m.id = ANY($2::text[])`, [tenant, ids]);
  return new Map((r.rows as Array<{ id: string; title: string; project: string }>).map((x) => [x.id, { title: x.title, project: x.project }]));
}

/**
 * The project of each session that the viewer can open. One index holds the first list, so 10,000 sessions take one
 * pass over it, and the answer has one row for each project. The second list is the sessions that have a folder only.
 */
export async function projectsOfSessions(tenant: string): Promise<Map<string, string>> {
  const r = await tenantQuery(await openPgPool(), tenant, `
    SELECT project_id AS project, string_agg(id, E'\\n') AS ids FROM memory_metadata
     WHERE tenant = $1 AND source_type = 'session' AND project_id <> '' GROUP BY project_id
    UNION ALL
    SELECT project_path, string_agg(id, E'\\n') FROM memory_metadata
     WHERE tenant = $1 AND source_type = 'session' AND project_id = '' AND project_path <> '' GROUP BY project_path`, [tenant]);
  const out = new Map<string, string>();
  for (const { project, ids } of r.rows as Array<{ project: string; ids: string }>) for (const id of ids.split('\n')) out.set(id, project);
  return out;
}
