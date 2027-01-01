/**
 * Compare the ledger with the server and queue the sessions the server lacks
 * (issue #21).
 *
 * For four days the ledger said 4,000 sessions were synced while the server held
 * 479, and nothing compared the two. One request to `/api/status/sessions` (about
 * 1 MB for 12,000 sessions) gives the server's list. A ledger row whose session
 * the server does not list is cleared, and the next bounded walk sends the
 * session. A session the server lists without a stored conversation counts as
 * missing. A session with a tombstone on the server is left alone: the server
 * refuses it.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDataDir } from '@chat-recall/engine/core/paths.js';
import { fetchWithTimeout } from './http.js';
import { getSyncedRows, forgetSessions } from './sync-ledger.js';

export type ReconcileMode = 'off' | 'report' | 'act';

/** Rows one run may clear, so the walks that follow stay inside their bounds. */
export const RECONCILE_MAX_PER_RUN = 2000;
export const RECONCILE_INTERVAL_MS = 24 * 60 * 60_000;
/** The next run after one that left sessions in the backlog. */
export const RECONCILE_BACKLOG_RETRY_MS = 30 * 60_000;

/** `CHAT_RECALL_LEDGER_RECONCILE`: `act` (default), `report` or `off`. */
export function reconcileMode(env: NodeJS.ProcessEnv = process.env): ReconcileMode {
  const raw = env.CHAT_RECALL_LEDGER_RECONCILE?.trim().toLowerCase();
  if (raw === 'off' || raw === 'report' || raw === 'act') return raw;
  return 'act';
}

export interface ReconcilePlan {
  /** Every ledger session that the server lacks, newest first. */
  missing: string[];
  /** The part of `missing` that one run clears. */
  queued: string[];
}

export function planReconcile(opts: {
  ledger: ReadonlyMap<string, { m: number; E?: 1 }>;
  serverIds: ReadonlySet<string>;
  deletedIds?: ReadonlySet<string>;
  limit?: number;
}): ReconcilePlan {
  const limit = opts.limit ?? RECONCILE_MAX_PER_RUN;
  const missing: Array<[string, number]> = [];
  for (const [id, row] of opts.ledger) {
    // A session with nothing to ship has no row on the server, and none is owed.
    if (row.E || opts.serverIds.has(id) || opts.deletedIds?.has(id)) continue;
    missing.push([id, row.m]);
  }
  missing.sort((a, b) => b[1] - a[1]);
  const ids = missing.map(([id]) => id);
  return { missing: ids, queued: ids.slice(0, limit) };
}

export interface ServerSessionList { ids: Set<string>; deleted: Set<string> }

type Fetcher = (url: string, init?: RequestInit, ms?: number) => Promise<Response>;

/** One request. Throws when the answer is not a session list, so a failed call never reads as an empty server. */
export async function fetchServerSessions(server: string, token: string, fetcher: Fetcher = fetchWithTimeout): Promise<ServerSessionList> {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  // A connection that sat idle while the caller worked (the deep verify computes for an hour between
  // its two requests) is reset by the server or a proxy, and the request fails with "fetch failed".
  // The request is a read, so it is sent again on a new connection.
  let res!: Response;
  for (let attempt = 1; ; attempt++) {
    try { res = await fetcher(`${server}/api/status/sessions`, { headers }, 120_000); break; }
    catch (err) { if (attempt >= 3) throw err; }
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} from /api/status/sessions`);
  const body = await res.json() as { sessions?: Array<{ id?: unknown }>; deleted?: unknown[]; empty?: unknown[] };
  if (!Array.isArray(body.sessions)) throw new Error('/api/status/sessions did not return a session list');
  const ids = new Set<string>();
  for (const s of body.sessions) if (typeof s.id === 'string') ids.add(s.id);
  // A session the server stores without a conversation counts as missing: the
  // restore of 2026-11-14 brought back about 7,300 rows whose conversations were gone.
  for (const e of body.empty ?? []) if (typeof e === 'string') ids.delete(e);
  const deleted = new Set<string>();
  for (const d of body.deleted ?? []) if (typeof d === 'string') deleted.add(d);
  return { ids, deleted };
}

export interface ReconcileResult { mode: ReconcileMode; missing: number; cleared: number; first: string[] }

export interface ReconcileDeps {
  listServer?: (server: string, token: string) => Promise<ServerSessionList>;
  ledgerRows?: (server: string) => ReadonlyMap<string, { m: number; E?: 1 }>;
  forget?: (server: string, ids: string[]) => void;
  log?: (line: string) => void;
}

export async function reconcileLedger(
  server: string, token: string, mode: ReconcileMode = reconcileMode(), deps: ReconcileDeps = {},
): Promise<ReconcileResult> {
  const log = deps.log ?? ((l: string) => console.error(l));
  if (mode === 'off') return { mode, missing: 0, cleared: 0, first: [] };
  const list = await (deps.listServer ?? fetchServerSessions)(server, token);
  const plan = planReconcile({
    ledger: (deps.ledgerRows ?? getSyncedRows)(server),
    serverIds: list.ids,
    deletedIds: list.deleted,
  });
  const first = plan.queued.slice(0, 5);
  if (plan.missing.length === 0) return { mode, missing: 0, cleared: 0, first };
  log(`[sync] the server lacks ${plan.missing.length} session(s) that the ledger marks as synced (mode ${mode}); first ids: ${first.join(', ')}`);
  if (mode === 'report') return { mode, missing: plan.missing.length, cleared: 0, first };
  (deps.forget ?? forgetSessions)(server, plan.queued);
  return { mode, missing: plan.missing.length, cleared: plan.queued.length, first };
}

/**
 * When the next check of each server is due, in `ledger-check.json` of the data
 * directory. An MCP daemon whose CLI was updated runs each sync as a new process
 * (sync-delegate.ts), so a clock in memory was empty at every sync: on 2027-01-01
 * one account with two such daemons asked for the list 291 times in 12 hours (issue #122).
 * `login` is a hash of the token: a new login can be another account, so its first
 * sync runs the check.
 */
interface Due { at: number; login: string }

const dueInMemory = new Map<string, Due>();

function dueFile(): string { return join(getDataDir(), 'ledger-check.json'); }

function readDue(): Record<string, Due> {
  try {
    const raw: unknown = JSON.parse(readFileSync(dueFile(), 'utf-8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, Due> : {};
  } catch { return {}; }
}

function setDue(server: string, due: Due): void {
  // The memory holds the clock of a process that cannot write its data directory.
  dueInMemory.set(server, due);
  try {
    mkdirSync(getDataDir(), { recursive: true });
    const temp = `${dueFile()}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ ...readDue(), [server]: due }));
    renameSync(temp, dueFile());
  } catch { /* the clock only saves a request, so it never fails a sync */ }
}

/**
 * Runs once a day for each server and login, in whichever process syncs. A failure is
 * logged and does not stop the walk: the ledger stays as it was, and the next sync tries again.
 */
export async function reconcileLedgerIfDue(
  server: string, token: string, now: number = Date.now(), deps: ReconcileDeps = {},
): Promise<ReconcileResult | null> {
  const login = createHash('sha256').update(token).digest('hex').slice(0, 16);
  const waits = (due: Due | undefined): boolean =>
    // A time more than one interval ahead comes from a clock that was wrong, so the check runs.
    !!due && due.login === login && due.at > now && due.at - now <= RECONCILE_INTERVAL_MS;
  if (waits(dueInMemory.get(server)) || waits(readDue()[server])) return null;
  const mode = reconcileMode();
  // `off` sends no request, so it leaves the clock alone and a later `act` runs at once.
  if (mode === 'off') return reconcileLedger(server, token, mode, deps);
  try {
    const result = await reconcileLedger(server, token, mode, deps);
    // A run clears at most RECONCILE_MAX_PER_RUN rows. When sessions are left, the
    // next run is due in half an hour, so a backlog of thousands does not wait days.
    const backlog = result.mode === 'act' && result.missing > result.cleared;
    setDue(server, { at: now + (backlog ? RECONCILE_BACKLOG_RETRY_MS : RECONCILE_INTERVAL_MS), login });
    return result;
  } catch (err) {
    (deps.log ?? ((l: string) => console.error(l)))(`[sync] ledger check against the server failed (the walk goes on): ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

/** Forget the clock in memory, as a new process does. */
export function _resetReconcileClockForTests(): void { dueInMemory.clear(); }
