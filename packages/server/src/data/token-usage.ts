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

/** One fill gives the projects to this many days, so the rows of before the column get them in time. */
const FILL_DAYS = 10;
type Projects = Record<string, string>;
interface StoredDay { day: string; buckets: string; projects: Projects | null }

const sessionsOf = (buckets: UsageBucket[]): string[] => [...new Set(buckets.map((b) => b.session))].filter((id) => id !== '');

/** The project of the sessions that the server has: the id of the project, or the folder of a session with no project. */
async function projectsOf(client: Client, tenant: string, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const r = await client.query(`
    SELECT id, coalesce(nullif(project_id, ''), project_path, '') AS project FROM memory_metadata
     WHERE tenant = $1 AND source_type = 'session' AND id = ANY($2::text[])`, [tenant, ids]);
  return new Map((r.rows as Array<{ id: string; project: string }>).map((x) => [x.id, x.project]));
}

type Device = { deviceId: string; authorSub: string };
interface Client { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> }

/** Run a change of the rows of one device. Two changes of one device wait for each other. */
async function changeDevice(tenant: string, from: Device, fn: (client: Client, key: string[]) => Promise<void>): Promise<void> {
  const key = [tenant, from.authorSub, from.deviceId];
  await tenantTx(await openPgPool(), tenant, async (client: Client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(['token_usage', ...key])]);
    await fn(client, key);
  });
}

/** Write the days that change: the stored rows with the reported buckets, and with the projects of their sessions. */
async function storeDays(client: Client, key: string[], rows: StoredDay[], reported: Map<number, StoredBucket[]>): Promise<void> {
  const stored = new Map(rows.map((r) => [Number(r.day), r]));
  const next = [...new Set([...stored.keys(), ...reported.keys()])].map((day) => {
    const row = stored.get(day);
    const before = row ? unpackDay(day, row.buckets) : [];
    const merged = mergeDay(before, reported.get(day) ?? []);
    return { day, buckets: merged ? packDay(day, merged) : row?.buckets ?? packDay(day, []), changed: merged !== null, known: row?.projects ?? null, sessions: sessionsOf(merged ?? before) };
  });
  const found = await projectsOf(client, key[0], [...new Set(next.flatMap((d) => d.sessions.filter((id) => !d.known?.[id])))]);
  const write = next.flatMap((d) => {
    const projects = Object.fromEntries(d.sessions.map((id) => [id, d.known?.[id] || found.get(id) || '']));
    const same = d.known !== null && d.sessions.every((id) => d.known![id] === projects[id]);
    return d.changed || !same ? [{ ...d, projects: JSON.stringify(projects) }] : [];
  });
  if (write.length === 0) return;
  await client.query(`
    INSERT INTO token_usage (tenant, author_sub, device_id, day, buckets, projects)
    SELECT $1, $2, $3, x.day, x.buckets, x.projects::jsonb FROM unnest($4::bigint[], $5::text[], $6::text[]) AS x(day, buckets, projects)
    ON CONFLICT (tenant, author_sub, device_id, day) DO UPDATE SET buckets = excluded.buckets, projects = excluded.projects`,
  [...key, write.map((d) => d.day), write.map((d) => d.buckets), write.map((d) => d.projects)]);
  const links = write.flatMap((d) => d.sessions.filter((id) => d.known?.[id] === undefined).map((id) => ({ id, day: d.day })));
  if (links.length === 0) return;
  await client.query(`
    INSERT INTO token_usage_sessions (tenant, author_sub, device_id, session_id, day)
    SELECT $1, $2, $3, x.id, x.day FROM unnest($4::text[], $5::bigint[]) AS x(id, day) ON CONFLICT DO NOTHING`,
  [...key, links.map((l) => l.id), links.map((l) => l.day)]);
}

/** Store the hours of a device. A report reads and writes only the days that it holds. */
export async function writeUsage(tenant: string, from: Device, upload: UsageUpload): Promise<void> {
  if (upload.buckets.length === 0) return;
  const days = new Map<number, StoredBucket[]>();
  for (const b of upload.buckets) {
    const day = Math.floor(b.hour / DAY_MS) * DAY_MS;
    let list = days.get(day);
    if (!list) days.set(day, list = []);
    list.push({ ...b, version: upload.version });
  }
  await changeDevice(tenant, from, async (client, key) => {
    // The lock keeps the projects that a session writes at the same time.
    const old = await client.query(`
      SELECT day, buckets, projects FROM token_usage
       WHERE tenant = $1 AND author_sub = $2 AND device_id = $3 AND day = ANY($4::bigint[]) ORDER BY day FOR UPDATE`, [...key, [...days.keys()]]);
    await storeDays(client, key, old.rows as StoredDay[], days);
  });
}

/**
 * Give the newest days of a device that have no projects their projects. The route runs it after its answer: ten days
 * hold thousands of sessions, and a report that filled them took 864 ms (issue #120).
 */
export async function fillProjects(tenant: string, from: Device): Promise<void> {
  await changeDevice(tenant, from, async (client, key) => {
    const old = await client.query(`
      SELECT day, buckets, projects FROM token_usage
       WHERE tenant = $1 AND author_sub = $2 AND device_id = $3 AND projects IS NULL ORDER BY day DESC LIMIT ${FILL_DAYS} FOR UPDATE`, key);
    await storeDays(client, key, old.rows as StoredDay[], new Map());
  });
}

/** A bucket with the project of its session. The project is empty when the server does not have the session. */
export type DeviceBucket = UsageBucket & { device: string; project: string };

/** The buckets from `from` up to `to`. The viewer of the request decides the devices. */
export async function readBuckets(tenant: string, from: number, to: number): Promise<DeviceBucket[]> {
  const r = await tenantQuery(await openPgPool(), tenant,
    'SELECT device_id, day, buckets, projects FROM token_usage WHERE tenant = $1 AND day > $2 AND day < $3 ORDER BY day', [tenant, from - DAY_MS, to]);
  const out: DeviceBucket[] = [];
  const rows = r.rows as Array<StoredDay & { device_id: string }>;
  // A row that no report has filled yet takes its projects from the sessions.
  const all = rows.some((row) => row.projects === null) ? await projectsOfSessions(tenant) : null;
  for (const row of rows) {
    for (const b of unpackDay(Number(row.day), row.buckets)) {
      const project = (row.projects === null ? all?.get(b.session) : row.projects[b.session]) ?? '';
      if (b.hour >= from && b.hour < to) out.push({ ...b, device: row.device_id, project });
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
 * The project of each session that the viewer can open, for the days with no projects. One index holds the first list, so 10,000 sessions take one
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
