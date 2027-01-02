/**
 * Prometheus metrics endpoint (P1-9).
 *
 * Renders the shared @prometheus-io/client registry (metrics/registry.ts) in the
 * Prometheus text exposition format so the cluster's Prometheus →
 * Alertmanager/Grafana stack can scrape it. The registry already carries the
 * live-updated HTTP (RED) histograms/counters, worker counters, and Node/process
 * metrics; on each scrape this handler ALSO refreshes the database-derived
 * gauges — capacity, security, work backlog, and SaaS business metrics — so a
 * single GET returns everything.
 *
 * The whole point of "verified-live secret findings" is that they should *page
 * someone*; `chatrecall_secret_findings_verified` is the alertable series. The
 * business gauges (MRR, conversions, churn) are sensitive, so for an
 * internet-exposed deployment set METRICS_TOKEN (Bearer) — Prometheus sends it
 * via `bearer_token_file`. No token ⇒ open on local/self-host; on the cloud
 * edition no token fails CLOSED for non-private source IPs (see metricsAccess).
 *
 * Mounted at `/metrics` (top-level, OUTSIDE `/api` → not tenant-scoped, and the
 * api rate-limiter doesn't apply).
 */
import express from 'express';
import { openPgPool, openPgPoolRo, tenantQuery } from '@chat-recall/engine/core/store/pg-pool.js';
import { createLogger } from '@chat-recall/engine/core/logger.js';
import { embedPolicy } from '@chat-recall/engine/core/store/embed-policy.js';
import { latestPoolStats, queryCostSummary } from '../middleware/request-cost.js';
import { edition } from '../util/mode.js';
import { billingEnabled } from '../util/billing.js';
import { queryBudgetMetrics } from '@munhq/data-kit/budget';
import { job } from '../data/rules.js';
import { eventStore, failureCounts, FLEET_FAILURE_KINDS, readDeviceStates, type DeviceStateRow } from '../data/client-events.js';
import {
  registry,
  gUp, gSessions, gChunks, gRawSessions, gSecretFindings, gSecretFindingsVerified, gTenants,
  gClientFailures24h, gCollectorsActive, gCollectorsStale,
  gPoolTotal, gPoolIdle, gPoolWaiting,
  gPendingVectors, gPendingVectorsCapped, gChunkTotalsWrong, gPendingSummaries, gPendingRealSummaries,
  gSubscriptions, gSubscriptionsByPlan, gMrrUsd, gTrialsActive, gTrialsExpiring24h,
  gTeamsTotal, gMembersTotal, gSignups24h, gConversions24h, gChurn24h,
} from '../metrics/registry.js';

const router = express.Router();
const log = createLogger('metrics');

/**
 * True for loopback/RFC1918/ULA/link-local source addresses (the direct TCP
 * peer, NOT X-Forwarded-For — that header is caller-controlled).
 */
function isPrivateAddress(ip: string): boolean {
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip; // IPv4-mapped IPv6
  if (/^127\./.test(v4) || v4 === '::1') return true;                      // loopback
  if (/^10\./.test(v4) || /^192\.168\./.test(v4)) return true;            // RFC1918
  const m172 = v4.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true; // RFC1918
  if (/^f[cd]/i.test(ip) || /^fe80:/i.test(ip)) return true;               // ULA / link-local v6
  return false;
}

type MetricsAccess = { ok: true } | { ok: false; status: number; message: string };

/**
 * Access policy for the metrics surface:
 *   - METRICS_TOKEN set → Bearer token required (401 otherwise). Unchanged.
 *   - METRICS_TOKEN unset, cloud edition → fail-closed for non-private source
 *     IPs (403), but private/loopback peers stay allowed so the in-cluster
 *     Prometheus (which scrapes tokenless today) keeps working.
 *     Trade-off, stated honestly: we check the DIRECT peer address, so a
 *     request proxied through an in-cluster ingress arrives from a private
 *     pod IP and passes. This blocks only direct external exposure; the real
 *     fix is setting METRICS_TOKEN + the ServiceMonitor bearer-token secret
 *     (logged as an error at boot via logMetricsExposureAtBoot).
 *   - METRICS_TOKEN unset, local/self-host → open (current behavior; the norm
 *     behind a private compose network / ingress allowlist).
 */
function metricsAccess(req: express.Request): MetricsAccess {
  const token = process.env.METRICS_TOKEN;
  if (token) {
    if (req.headers.authorization === `Bearer ${token}`) return { ok: true };
    return { ok: false, status: 401, message: 'unauthorized' };
  }
  if (edition() === 'cloud') {
    const peer = req.socket.remoteAddress ?? '';
    if (isPrivateAddress(peer)) return { ok: true };
    return {
      ok: false,
      status: 403,
      message: 'metrics disabled for external callers: set METRICS_TOKEN on the server and the matching bearer-token secret on the Prometheus ServiceMonitor',
    };
  }
  return { ok: true };
}

/**
 * Boot-time exposure check — call once from server startup. On the cloud
 * edition with no METRICS_TOKEN, /metrics (MRR, churn, tenant counts, secret
 * findings) is reachable by anything that can hit the pod from a private
 * address, and external callers are only blocked by the peer-IP heuristic
 * above. That's a stopgap, not auth — say so loudly.
 */
export function logMetricsExposureAtBoot(): void {
  if (edition() === 'cloud' && !process.env.METRICS_TOKEN) {
    log.error(
      'METRICS_TOKEN is unset on the cloud edition: /metrics (business + security gauges) is only protected by a private-source-IP check. Set METRICS_TOKEN and configure the Prometheus ServiceMonitor bearer-token secret before exposing this deployment.',
    );
  }
}

/** Per-tenant prices in USD/month for MRR, from BILLING_PRICE_USD_MAP (JSON,
 *  keyed by Stripe price id) with BILLING_PRICE_USD as a flat fallback for every
 *  active sub whose plan isn't in the map. Parsed once. */
const priceMap: Record<string, number> = (() => {
  try {
    return JSON.parse(process.env.BILLING_PRICE_USD_MAP || '{}');
  } catch {
    return {};
  }
})();
const flatPriceUsd = Number(process.env.BILLING_PRICE_USD) || 0;

// ── DB collectors (shared by `/` and `/backlog`) ─────────────────────────────

/**
 * How long a monitoring read may wait for a lock before giving up.
 *
 * These reads touch several tables inside one transaction, and the migrate init
 * container runs `ALTER TABLE … ADD COLUMN IF NOT EXISTS` on every pod start —
 * which the autoscaler triggers routinely. Without a bound that is a lock cycle:
 * production logged `deadlock detected` here, and the victim Postgres picks
 * could just as well be the migration, which crashloops a pod. Monitoring is
 * the side that must yield, so it fails fast and the caller serves the last
 * snapshot instead.
 */
const METRICS_LOCK_TIMEOUT_MS = Math.max(100, Number(process.env.METRICS_LOCK_TIMEOUT_MS) || 2000);

/** A lock wait, a deadlock, or a cancelled statement — expected under DDL, and
 *  never worth an error line or a failed scrape. */
export function isLockContention(e: unknown): boolean {
  const code = (e as { code?: string })?.code;
  //          deadlock_detected | lock_not_available | query_canceled
  return code === '40P01' || code === '55P03' || code === '57014';
}

/**
 * Capacity + security counts. The data tables are RLS-scoped by the
 * `app.tenant` GUC, so a plain server-wide COUNT returns 0 on the cloud. We sum
 * per tenant INSIDE each tenant's RLS context AND filter on `tenant=$1` — the
 * explicit filter keeps totals correct on self-host where RLS isn't enforced.
 */
async function collectCapacity(pool: any, slugs: string[]) {
  let sessions = 0, chunks = 0, raw = 0, findings = 0, verified = 0;
  for (const t of slugs) {
    let r: Record<string, unknown> | undefined;
    try {
      r = (await tenantQuery(pool, t, `
        SELECT
          (SELECT count(*) FROM memory_metadata WHERE tenant=$1 AND source_type='session') AS sessions,
          (SELECT COALESCE(sum(chunks), 0) FROM chunk_totals WHERE tenant=$1) AS chunks,
          (SELECT count(*) FROM raw_sessions    WHERE tenant=$1) AS raw,
          (SELECT count(*) FROM secret_findings WHERE tenant=$1) AS findings,
          (SELECT count(*) FROM secret_findings WHERE tenant=$1 AND verified=1) AS verified
      `, [t], { lockTimeoutMs: METRICS_LOCK_TIMEOUT_MS })).rows[0];
    } catch (e) {
      // One unreadable tenant must not void the whole scrape: a slightly low
      // total beats no metrics at all, and DDL only blocks for seconds.
      if (!isLockContention(e)) throw e;
      log.warn({ tenant: t }, 'capacity: skipped a tenant waiting on a lock');
      continue;
    }
    if (!r) continue;
    sessions += Number(r.sessions); chunks += Number(r.chunks); raw += Number(r.raw);
    findings += Number(r.findings); verified += Number(r.verified);
  }
  return { sessions, chunks, raw, findings, verified };
}

/**
 * Fleet health — failures reported, and collectors that stopped reporting at all.
 *
 * The failures come from the events in ClickHouse. A server with no event store
 * counts the devices whose last failure is in the window. The active and the
 * stale devices come from `device_state`, one row for each device. The table is
 * RLS-scoped by `app.tenant`, so each tenant is read in its own context, like
 * collectCapacity. A device reports under one tenant, so the counts add up.
 *
 * A dead collector cannot report its own death, so `stale` is measured by
 * ABSENCE: a device that reported inside the last 7 days and has said nothing
 * for 6 hours. Bounding it to 7 days keeps a machine that was retired months
 * ago from alerting forever.
 */
export async function collectFleetHealth(pool: any, slugs: string[]): Promise<{ failures: Record<string, number>; active: number; stale: number }> {
  const now = Date.now();
  const states: DeviceStateRow[] = [];
  let failures: Record<string, number> = {};
  try {
    for (const t of slugs) {
      try {
        states.push(...await readDeviceStates(pool, t, { lockTimeoutMs: METRICS_LOCK_TIMEOUT_MS }));
      } catch (e) {
        if (!isLockContention(e)) throw e;
        log.warn({ tenant: t }, 'fleet health: skipped a tenant waiting on a lock');
      }
    }
    failures = eventStore() ? await failureCounts(now - DAY_MS) : lastFailureCounts(states, now);
  } catch (e) {
    // Never void a scrape for this. Capacity and pool gauges are the ones that
    // page; fleet health is a diagnosis aid and can be a tick late.
    log.warn({ err: e }, 'fleet health: skipped this scrape');
  }
  return { failures, ...countCollectors(states, now) };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The devices whose last failure is in the last 24 hours, by the kind of that failure. */
export function lastFailureCounts(states: DeviceStateRow[], now: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of states) {
    if (s.lastFailureAt == null || s.lastFailureAt <= now - DAY_MS || !FLEET_FAILURE_KINDS.includes(s.lastFailureKind)) continue;
    out[s.lastFailureKind] = (out[s.lastFailureKind] ?? 0) + 1;
  }
  return out;
}

/**
 * Two windows, because two kinds of device report differently.
 *
 * A collector on a version that sends collector_heartbeat beats every 5 minutes
 * whether or not it had work, so 30 minutes of silence is already a fault. One on
 * an older version is only heard from when a sync happens, so it needs a window
 * wide enough for a closed laptop: 6 hours.
 */
export function countCollectors(states: DeviceStateRow[], now: number): { active: number; stale: number } {
  let active = 0, stale = 0;
  for (const s of states) {
    if (s.lastReportAt > now - DAY_MS) active++;
    const silent = s.lastHeartbeatAt != null
      ? s.lastHeartbeatAt <= now - 30 * 60 * 1000
      : s.lastReportAt <= now - 6 * 60 * 60 * 1000;
    if (s.lastReportAt > now - 7 * DAY_MS && silent) stale++;
  }
  return { active, stale };
}

/**
 * Work backlog across tenants — the KEDA scale signal. `pendingRealSummaries`
 * excludes trivial sessions (<= SUMMARY_MIN_TURNS) that resolve to first_prompt
 * with NO LLM call, so KEDA scales OVMS on summaries that actually need compute.
 *
 * `pendingVectors` counts the chunks the embed worker will embed
 * (embed-policy.ts), not every chunk without a vector: 109,434 of the 275,470
 * non-empty chunks of the largest tenant are embeddable. The count took 5.0 s
 * over all chunks and 1.1 s with the policy filter.
 *
 * #10: it now reads `memory_chunks.has_vector`, the write-through flag the
 * embedder maintains (vector.ts), instead of `NOT EXISTS (SELECT 1 FROM
 * memory_vectors …)` per chunk — 661 ms on 314,805 chunks. The count is served
 * from idx_chunks_pending_vector_v2, which holds only embeddable, non-trivial
 * chunks still waiting for a vector, so the per-chunk metadata EXISTS that
 * discarded 95% of the old index scan is gone too.
 *
 * #10, last step: the count is BOUNDED per tenant (PENDING_VECTORS_CAP, default
 * 20,000). An exact count has to scan the tenant's whole pending index — 111,841
 * entries on the largest tenant, 45–68 ms even as an index-only scan with a
 * clean visibility map, and it grows with the backlog. The gauge only has to
 * cross a scaling or alert threshold, so the check stops at the ceiling and
 * reports `pendingVectorsCapped` when it hit it: the number is exact below the
 * ceiling and "at least this much" above it, and the check is bounded no matter
 * how large the backlog gets.
 *
 * The chunk check is its OWN statement, separate from the two summary counts it
 * used to share. The summary counts scan `session_metadata` (a seq scan and an
 * EXISTS per pending session) and cost 100 ms+ on the largest tenant; bundled
 * with the chunk check, that made the check's own pg_stat_statements entry read
 * over the goal no matter how fast the chunk count got.
 */
export const DEFAULT_PENDING_VECTORS_CAP = 20_000;
/** Per-tenant ceiling on the pending-vector count, from PENDING_VECTORS_CAP. */
export function pendingVectorCap(raw: string | undefined = process.env.PENDING_VECTORS_CAP): number {
  return Math.max(100, Number(raw) || DEFAULT_PENDING_VECTORS_CAP);
}

/**
 * The sessions of a tenant with no summary, and those with more turns than `$2`.
 * `summary = ''` is the predicate of idx_session_metadata_pending, so the read has the size of the backlog.
 */
export const PENDING_SUMMARIES_SQL = `
  SELECT
    (SELECT count(*) FROM session_metadata
       WHERE tenant = $1 AND summary = '') AS pending_summaries,
    (SELECT count(*) FROM session_metadata sm
       WHERE sm.tenant = $1 AND sm.summary = ''
         AND EXISTS (SELECT 1 FROM memory_metadata m
                      WHERE m.tenant = sm.tenant AND m.id = sm.session_id AND m.source_type = 'session'
                        AND m.extra_json LIKE '{%'
                        AND COALESCE(NULLIF(m.extra_json::jsonb ->> 'messageCount', '')::int, 999) > $2)
    ) AS pending_real_summaries`;

async function collectBacklog(pool: any, slugs: string[]) {
  const minTurns = Math.max(0, Number(process.env.SUMMARY_MIN_TURNS) || 4);
  const policy = embedPolicy();
  const cap = pendingVectorCap();
  let pendingVectors = 0, pendingSummaries = 0, pendingRealSummaries = 0, pendingVectorsCapped = false;
  for (const t of slugs) {
    let v: Record<string, unknown> | undefined;
    let s: Record<string, unknown> | undefined;
    try {
      // The database keeps the sums in the transaction of each write. This
      // worker puts the small rows together, so each read stays short.
      await tenantQuery(pool, t, 'SELECT chunk_totals_fold($1)', [t], { lockTimeoutMs: METRICS_LOCK_TIMEOUT_MS });
      await tenantQuery(pool, t, 'SELECT item_totals_fold($1)', [t], { lockTimeoutMs: METRICS_LOCK_TIMEOUT_MS });
      v = (await tenantQuery(pool, t, `
      SELECT LEAST(COALESCE(SUM(${policy.includeAll ? 'pending_all' : 'pending'}), 0), $2) AS pending_vectors
        FROM chunk_totals WHERE tenant = $1
      `, [t, cap], { lockTimeoutMs: METRICS_LOCK_TIMEOUT_MS })).rows[0];
      s = (await tenantQuery(pool, t, PENDING_SUMMARIES_SQL, [t, minTurns], { lockTimeoutMs: METRICS_LOCK_TIMEOUT_MS })).rows[0];
    } catch (e) {
      // Same rule as collectCapacity: skip the tenant, keep the scrape. The
      // backlog feeds KEDA, and a slightly low number scales correctly while a
      // thrown error leaves the scalers on a stale snapshot.
      if (!isLockContention(e)) throw e;
      log.warn({ tenant: t }, 'backlog: skipped a tenant waiting on a lock');
      continue;
    }
    if (v) {
      const n = Number(v.pending_vectors);
      if (n >= cap) pendingVectorsCapped = true;
      pendingVectors += n;
    }
    if (s) {
      pendingSummaries += Number(s.pending_summaries);
      pendingRealSummaries += Number(s.pending_real_summaries);
    }
  }
  return { pendingVectors, pendingSummaries, pendingRealSummaries, pendingVectorsCapped };
}

/**
 * SaaS business metrics from the control plane (NOT RLS-walled, so plain pool
 * queries). Sets subscription counts by status/plan, MRR, trials, and the 24h
 * signup/conversion/churn rates.
 */
async function collectBusiness(pool: any) {
  const now = Date.now();
  const dayAgo = now - 24 * 3600 * 1000;

  // Subscriptions by status, and by plan+status (for MRR + funnel).
  const byPlan = (await pool.query(
    `SELECT coalesce(plan,'unknown') AS plan, coalesce(status,'none') AS status, count(*)::int AS n
       FROM entitlements GROUP BY plan, status`,
  )).rows as Array<{ plan: string; status: string; n: number }>;

  // Reset label sets each scrape so vanished plans/statuses don't linger.
  gSubscriptionsByPlan.reset();
  const byStatus: Record<string, number> = { active: 0, trialing: 0, past_due: 0, canceled: 0, none: 0 };
  let mrr = 0;
  for (const row of byPlan) {
    gSubscriptionsByPlan.set({ plan: row.plan, status: row.status }, row.n);
    byStatus[row.status] = (byStatus[row.status] || 0) + row.n;
    if (row.status === 'active') {
      const price = priceMap[row.plan] ?? flatPriceUsd;
      mrr += price * row.n;
    }
  }
  for (const status of ['active', 'trialing', 'past_due', 'canceled', 'none']) {
    gSubscriptions.set({ status }, byStatus[status] || 0);
  }
  gMrrUsd.set(mrr);

  const one = async (sql: string, params: unknown[] = []): Promise<number> =>
    Number((await pool.query(sql, params)).rows[0]?.n ?? 0);

  gTrialsActive.set(byStatus.trialing || 0);
  gTrialsExpiring24h.set(await one(
    `SELECT count(*)::int AS n FROM entitlements
       WHERE status='trialing' AND current_period_end IS NOT NULL
         AND current_period_end BETWEEN $1 AND $2`, [now, now + 24 * 3600 * 1000]));
  gTeamsTotal.set(await one(`SELECT count(*)::int AS n FROM teams`));
  gMembersTotal.set(await one(`SELECT count(*)::int AS n FROM memberships`));
  gSignups24h.set(await one(`SELECT count(*)::int AS n FROM teams WHERE created_at > $1`, [dayAgo]));
  gConversions24h.set(await one(
    `SELECT count(*)::int AS n FROM entitlements WHERE status='active' AND updated_at > $1`, [dayAgo]));
  gChurn24h.set(await one(
    `SELECT count(*)::int AS n FROM entitlements WHERE status='canceled' AND updated_at > $1`, [dayAgo]));
}

// ── Backlog cache (KEDA-safe) ────────────────────────────────────────────────
// The backlog COUNTs (per-tenant RLS anti-join over 100k+ chunks + a jsonb
// messageCount parse) take seconds — too slow for KEDA's metrics-api timeout.
// That made BOTH the OVMS summaries and Ollama embeddings scalers read
// <unknown> and stop scaling (FailedGetExternalMetric). So we compute it on a
// BACKGROUND timer and serve the last snapshot instantly; KEDA/Prometheus never
// block on the query.
interface BacklogSnapshot { pendingVectors: number; pendingSummaries: number; pendingRealSummaries: number; pendingVectorsCapped: boolean; tenants: number; at: number; }
let backlogCache: BacklogSnapshot = { pendingVectors: 0, pendingSummaries: 0, pendingRealSummaries: 0, pendingVectorsCapped: false, tenants: 0, at: 0 };
let backlogRefreshing = false;

/**
 * Tenants whose pending work the workers will actually drain. The summary and
 * vector-backfill workers skip non-entitled (free) tenants, so counting their
 * backlog would make KEDA scale OVMS up for work nobody processes. Entitled =
 * a live `entitlements` row (active|trialing, period unexpired). With billing
 * off (self-host) the workers skip nobody, so every tenant counts — unchanged.
 */
async function backlogTenants(pool: any): Promise<string[]> {
  if (!billingEnabled()) {
    return (await pool.query('SELECT tenant FROM tenants')).rows.map((r: any) => r.tenant);
  }
  return (await pool.query(
    `SELECT t.tenant FROM tenants t
      WHERE EXISTS (SELECT 1 FROM entitlements e
                     WHERE e.tenant = t.tenant
                       AND e.status IN ('active','trialing')
                       AND (e.current_period_end IS NULL OR e.current_period_end > $1))`,
    [Date.now()],
  )).rows.map((r: any) => r.tenant);
}

async function refreshBacklog(): Promise<void> {
  if (backlogRefreshing) return;
  backlogRefreshing = true;
  try {
    // Deliberately the RW pooler, NOT openPgPoolRo: this seconds-long COUNT was
    // cancelled by WAL replay on the hot standby ("conflict with recovery") on
    // nearly every tick while the embedding backfill streams writes — the KEDA
    // scalers ran blind on a stale snapshot and the log spammed a warn/min. A
    // bounded count every BACKLOG_REFRESH_MS is cheap on the primary; a read
    // that reliably dies on the replica offloads nothing.
    const pool = await openPgPool();
    const slugs: string[] = await backlogTenants(pool);
    const b = await collectBacklog(pool, slugs);
    backlogCache = { ...b, tenants: slugs.length, at: Date.now() };
  } catch (e) {
    log.warn({ err: e instanceof Error ? e.message : String(e) }, 'backlog refresh failed (serving last value)');
  } finally {
    backlogRefreshing = false;
  }
}

/** Default pause between two backlog refreshes, per pod. */
export const DEFAULT_BACKLOG_REFRESH_MS = 120_000;

/**
 * Pause between two backlog refreshes, from BACKLOG_REFRESH_MS.
 *
 * Every pod runs the refresh for every billed tenant. At 15 s the pending
 * vectors count ran 157,902 times in four days at 4.4 s each, 690,034 s of
 * database time. The consumers are the KEDA scalers (30 s poll, 300 s
 * cooldown) and two alerts that wait 2 h, so two minutes is fresh enough.
 */
export function backlogRefreshMs(raw: string | undefined = process.env.BACKLOG_REFRESH_MS): number {
  return Math.max(5000, Number(raw) || DEFAULT_BACKLOG_REFRESH_MS);
}

/** How often a pod asks whether the compare of this day ran. */
const TOTALS_CHECK_MS = 60 * 60 * 1000;

/** Compare the kept sums of the chunks with a count of them, and report each difference. */
export async function checkChunkTotals(pool: any): Promise<number> {
  const slugs = (await pool.query('SELECT tenant FROM tenants')).rows.map((r: { tenant: string }) => r.tenant) as string[];
  let wrong = 0;
  for (const t of slugs) {
    const rows = (await tenantQuery(pool, t, 'SELECT kind, kept, counted FROM chunk_totals_wrong($1)', [t])).rows; // desk: allow Q-PERF-5 row security opens one workspace at a time, and one pod runs the check one time a day
    for (const r of rows) log.error({ tenant: t, kind: r.kind, kept: Number(r.kept), counted: Number(r.counted) }, 'the kept sum of the chunks is wrong');
    wrong += rows.length;
    const items = (await tenantQuery(pool, t, 'SELECT source_type, missing FROM item_totals_diff($1)', [t])).rows; // desk: allow Q-PERF-5 row security opens one workspace at a time, and one pod runs the check one time a day
    for (const r of items) log.error({ tenant: t, kind: r.source_type, missing: Number(r.missing) }, 'the kept sum of the items is wrong');
    wrong += items.length;
  }
  return wrong;
}

/**
 * The compare reads every chunk, 9.3 s on the largest workspace on 2027-01-01. One pod runs it one time a day, and the
 * row of schema_bootstrap holds the time and the result for all pods. With a timer in each pod, each rollout ran it
 * again: 1,642 calls read 1.9 million blocks in 6 hours on 2027-01-02.
 */
export async function dailyTotalsCheck(pool: any, check: (pool: any) => Promise<number> = checkChunkTotals): Promise<number> {
  const mine = await pool.query(
    `UPDATE schema_bootstrap SET totals_checked_at = now()
      WHERE id = 1 AND (totals_checked_at IS NULL OR totals_checked_at < now() - interval '1 day') RETURNING id`);
  if (mine.rows.length > 0) {
    try {
      await pool.query('UPDATE schema_bootstrap SET totals_wrong = $1 WHERE id = 1', [await check(pool)]);
    } catch (e) {
      // The next pod that asks runs the compare that did not end.
      await pool.query('UPDATE schema_bootstrap SET totals_checked_at = NULL WHERE id = 1');
      throw e;
    }
  }
  const { rows } = await pool.query('SELECT totals_wrong FROM schema_bootstrap WHERE id = 1');
  const wrong = Number(rows[0]?.totals_wrong ?? 0);
  gChunkTotalsWrong.set(wrong);
  return wrong;
}

async function runTotalsCheck(): Promise<void> {
  try {
    await dailyTotalsCheck(await openPgPool());
  } catch (e) {
    log.warn({ err: e instanceof Error ? e.message : String(e) }, 'the compare of the chunk sums did not run');
  }
}

let backlogStarted = false;
/** Start the background backlog refresher (server mode). Idempotent. */
export function startBacklogRefresher(): void {
  if (backlogStarted) return;
  backlogStarted = true;
  void job('backlog-metrics', refreshBacklog);             // warm immediately at boot
  const ms = backlogRefreshMs();
  setInterval(() => { void job('backlog-metrics', refreshBacklog); }, ms).unref();
  // The first compare waits for the busy start of the pod.
  setTimeout(() => { void job('chunk-totals-check', runTotalsCheck); }, 10 * 60 * 1000).unref();
  setInterval(() => { void job('chunk-totals-check', runTotalsCheck); }, TOTALS_CHECK_MS).unref();
}

// ── Capacity/fleet/business cache (scrape-safe) ─────────────────────────────
// #9: the per-tenant capacity COUNTs (5 subqueries × every tenant) ran 6,219
// times in 1.5 hours and became a top-5 query on the primary. Like the backlog,
// compute on a BACKGROUND timer and serve the last snapshot instantly so a
// Prometheus scrape never runs the heavy counts.
interface DashboardSnapshot {
  sessions: number; chunks: number; raw: number; findings: number; verified: number; tenants: number;
  fleet: { failures: Record<string, number>; active: number; stale: number };
  at: number;
}
let dashboardCache: DashboardSnapshot = {
  sessions: 0, chunks: 0, raw: 0, findings: 0, verified: 0, tenants: 0,
  fleet: { failures: {}, active: 0, stale: 0 }, at: 0,
};
let dashboardRefreshing = false;
let dashboardStarted = false;

/** Default pause between dashboard metric refreshes. Consumers (Prometheus
 *  scrape, operator eyes) tolerate staleness of a minute; the cost of running
 *  per-tenant COUNTs every scrape is not. */
export const DEFAULT_DASHBOARD_REFRESH_MS = 60_000;
export function dashboardRefreshMs(raw: string | undefined = process.env.DASHBOARD_REFRESH_MS): number {
  return Math.max(5000, Number(raw) || DEFAULT_DASHBOARD_REFRESH_MS);
}

async function refreshDashboard(): Promise<void> {
  if (dashboardRefreshing) return;
  dashboardRefreshing = true;
  try {
    const pool = await openPgPoolRo();
    const slugs: string[] = (await pool.query('SELECT tenant FROM tenants')).rows.map((r: any) => r.tenant);
    const cap = await collectCapacity(pool, slugs);
    const fleet = await collectFleetHealth(pool, slugs);
    dashboardCache = { ...cap, tenants: slugs.length, fleet, at: Date.now() };
  } catch (e) {
    log.warn({ err: e instanceof Error ? e.message : String(e) }, 'dashboard metrics refresh failed (serving last value)');
  } finally {
    dashboardRefreshing = false;
  }
}

export function startDashboardRefresher(): void {
  if (dashboardStarted) return;
  dashboardStarted = true;
  void job('dashboard-metrics', refreshDashboard);
  const ms = dashboardRefreshMs();
  setInterval(() => { void job('dashboard-metrics', refreshDashboard); }, ms).unref();
}

// ── GET /metrics ─────────────────────────────────────────────────────────────
router.get('/', async (req, res) => {
  const access = metricsAccess(req);
  if (!access.ok) return res.status(access.status).type('text/plain').send(access.message);

  try {
    // Capacity + fleet come from the background cache (#9): a scrape never runs
    // the per-tenant COUNTs. Business metrics (control-plane tables, not RLS-
    // walled, cheap) still refresh on scrape so MRR/churn stay timely.
    const cap = dashboardCache;
    gSessions.set(cap.sessions);
    gChunks.set(cap.chunks);
    gRawSessions.set(cap.raw);
    gSecretFindings.set(cap.findings);
    gSecretFindingsVerified.set(cap.verified);
    gTenants.set(cap.tenants);

    gClientFailures24h.reset();   // a kind that stopped happening must go to 0, not keep its last value
    for (const [kind, n] of Object.entries(cap.fleet.failures)) gClientFailures24h.labels(kind).set(n);
    gCollectorsActive.set(cap.fleet.active);
    gCollectorsStale.set(cap.fleet.stale);

    const ps = latestPoolStats();
    gPoolTotal.set(ps.total);
    gPoolIdle.set(ps.idle);
    gPoolWaiting.set(ps.waiting);

    // Backlog from the background cache (never run the heavy query on a scrape).
    gPendingVectors.set(backlogCache.pendingVectors);
    gPendingVectorsCapped.set(backlogCache.pendingVectorsCapped ? 1 : 0);
    gPendingSummaries.set(backlogCache.pendingSummaries);
    gPendingRealSummaries.set(backlogCache.pendingRealSummaries);

    const pool = await openPgPoolRo();
    await collectBusiness(pool);

    gUp.set(1);
  } catch (e) {
    // Surface a scrapeable down-signal instead of a 500 so Prometheus can alert
    // on chatrecall_up==0 rather than a missing target.
    gUp.set(0);
    // Lock contention is expected while a migration runs and is not a fault:
    // warn, and let the scrape return what was already set. Anything else stays
    // an error, because a broken metrics endpoint blinds the scalers.
    const msg = e instanceof Error ? e.message : String(e);
    if (isLockContention(e)) log.warn({ err: msg }, 'metrics scrape yielded to a lock');
    else log.error({ err: msg }, 'metrics query failed');
  }

  res.set('Content-Type', registry.contentType);
  // The kit keeps the counts of its data rules in its own registry.
  res.send(`${await registry.metrics()}\n${queryBudgetMetrics()}`);
});

// Rate-limit cost telemetry summary (JSON): per-class latency percentiles +
// request rate, the noisiest tenants, and pool saturation over a window, from
// the samples of the replica that answers. `since` is the oldest sample.
// Prometheus has the history of all replicas (chatrecall_request_cost_*).
// Gated by the same METRICS_TOKEN. ?window=<minutes> (default 60).
router.get('/rl-cost', async (req, res) => {
  const access = metricsAccess(req);
  if (!access.ok) return res.status(access.status).json({ error: access.message });
  try {
    const windowMinutes = Math.max(1, Math.min(Number(req.query.window) || 60, 10080));
    const summary = queryCostSummary(windowMinutes);
    res.json({ windowMinutes, ...summary });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// Work-backlog gauges (JSON) for the KEDA metrics-api scaler. Returns the
// cross-tenant count of work still pending so KEDA scales the OVMS embeddings /
// summaries deployments on PENDING WORK rather than CPU. Unauthenticated by
// default (cluster-internal); gated by METRICS_TOKEN when set.
router.get('/backlog', (req, res) => {
  const access = metricsAccess(req);
  if (!access.ok) return res.status(access.status).json({ error: access.message });
  // Served from the in-memory snapshot — instant, so KEDA's metrics-api never
  // times out. `at` lets a consumer see snapshot freshness if it cares.
  const { pendingVectors, pendingSummaries, pendingRealSummaries, pendingVectorsCapped, tenants } = backlogCache;
  res.json({ pendingVectors, pendingSummaries, pendingRealSummaries, pendingVectorsCapped, tenants });
});

export default router;
