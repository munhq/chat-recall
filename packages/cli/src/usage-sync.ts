/** Sends the hourly token totals of this machine to one server. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getDataDir } from '@chat-recall/engine/core/paths.js';
import { fetchWhenAdmitted, type Wait } from './admitted-fetch.js';
import { collectUsage, USAGE_READERS, USAGE_VERSION, type UsageState } from '@chat-recall/engine/core/usage/index.js';

/** Time between two reports of the watch loop. */
const EVERY_MS = 5 * 60_000;
const BUCKETS_PER_REQUEST = 1000;
const TIMEOUT_MS = 60_000;

interface Saved { state: UsageState | null; at: number }
type SavedByServer = Record<string, Saved>;

const statePath = (): string => join(getDataDir(), 'usage-sync.json');

function loadAll(): SavedByServer {
  try {
    const v = JSON.parse(readFileSync(statePath(), 'utf-8'));
    return v && typeof v === 'object' ? v as SavedByServer : {};
  } catch { return {}; }
}

function save(server: string, saved: Saved): void {
  const all = { ...loadAll(), [server]: saved };
  const path = statePath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, JSON.stringify(all));
  renameSync(`${path}.tmp`, path);
}

export interface UsageSyncOpts { full?: boolean; excludeTools?: ReadonlySet<string>; now?: number; fetch?: typeof fetch; collect?: typeof collectUsage; wait?: Wait }

/** Returns the number of buckets sent, or null when no report was due or the server has no usage route. */
export async function syncUsage(cred: { serverUrl: string; token?: string | null }, opts: UsageSyncOpts = {}): Promise<number | null> {
  const base = cred.serverUrl.replace(/\/+$/, '');
  const now = opts.now ?? Date.now();
  const saved = loadAll()[base];
  if (!opts.full && saved && now - saved.at < EVERY_MS && now >= saved.at) return null;

  const send = (body: object): Promise<Response> => fetchWhenAdmitted(() => (opts.fetch ?? fetch)(`${base}/api/sync/usage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cred.token ? { authorization: `Bearer ${cred.token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }), opts.wait);

  // The first read covers all transcripts, so ask first whether the server has the route.
  const probe = await send({ version: USAGE_VERSION, buckets: [] });
  if (probe.status === 404) {
    save(base, { state: saved?.state ?? null, at: now });
    return null;
  }
  if (!probe.ok) throw new Error(`HTTP ${probe.status}`);

  const { buckets, state, failed } = await (opts.collect ?? collectUsage)(opts.full ? null : saved?.state ?? null, {
    now, readers: USAGE_READERS.filter((r) => !opts.excludeTools?.has(r.tool)),
  });
  for (let i = 0; i < buckets.length; i += BUCKETS_PER_REQUEST) {
    const res = await send({ version: state.version, buckets: buckets.slice(i, i + BUCKETS_PER_REQUEST) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }
  save(base, { state, at: now });
  for (const f of failed) console.error(`[sync] the token usage of ${f.tool} was not read: ${f.error}`);
  return buckets.length;
}
