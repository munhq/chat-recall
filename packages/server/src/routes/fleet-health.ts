/**
 * GET /api/health/fleet — one place that answers "is chat-recall actually
 * working on my machines?"
 *
 * ── Why this exists ──────────────────────────────────────────────────────
 * Every silent failure in this system was found by a human asking about one
 * specific session, then a forensic dig. The reason is that healthy and broken
 * look identical from outside: a sync run prints `15604 skipped` whether the
 * corpus is complete or a third of a session is missing, a daemon running
 * two-day-old code logs nothing unusual, and a transcript folder nobody approved
 * is simply absent from every report.
 *
 * Real cases from 2026-08-02..04, each of which would have been ONE LINE here:
 *   - a laptop's daemon ran stale code for a day after the fix shipped
 *   - a work profile was discovered but never synced; nobody knew it existed
 *   - the field-reconcile batch 500'd on every sync for 13 days
 *   - a session sat 589 records short with its ledger claiming complete
 *
 * So this reports, per device: when we last heard from it, how much it has
 * actually stored, how many transcript folders are syncing versus waiting for a
 * decision, and what CLI it is on — plus explicit WARNINGS, because a number the
 * reader has to interpret is a number that gets skipped.
 *
 * Read-only: one control-plane query, one aggregate, one settings read, one row for
 * each device from `device_state`, and the counts of 7 days from ClickHouse.
 */

import express from 'express';
import { createControlPlane, createStore } from '../imports.js';
import { cliRelease } from '../util/cli-release.js';
import { openPgPool } from '@chat-recall/engine/core/store/pg-pool.js';
import { createLogger } from '@chat-recall/engine/core/logger.js';
import { clickhouseRows, eventStore, readDeviceStates, type DeviceStateRow } from '../data/client-events.js';

const log = createLogger('fleet-health');

/**
 * Turn one device's raw facts into health + warnings. PURE and exported so the
 * tests exercise the real logic — an earlier test file re-implemented this in its
 * harness, which meant it could pass while the endpoint was broken.
 */
export function classifyDevice(
  d: { deviceId: string; os: string | null; cliVersion: string | null; lastSeenAt: number | null },
  activity: { sessions: number; lastSyncAt: number } | null,
  reported: ReportedSource[],
  now: number,
  telemetry?: DeviceTelemetry,
  /** The CLI release this server ships, for the version-drift warning. */
  offeredCli?: string | null,
  /** The last report of the device, from `device_state`. */
  state?: DeviceStateRow,
): DeviceHealth {
  const mine = reported.filter((s) => (s.device || '') === d.deviceId);
  const folders = {
    syncing:  mine.filter((s) => s.decision === 'primary' || s.decision === 'approved').length,
    pending:  mine.filter((s) => s.decision === 'pending').length,
    declined: mine.filter((s) => s.decision === 'declined').length,
  };

  const warnings: string[] = [];
  const notes: string[] = [];
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
  if (folders.pending > 0) {
    const n = mine.filter((s) => s.decision === 'pending').reduce((sum, s) => sum + (s.sessions || 0), 0);
    warnings.push(
      `${count(folders.pending, 'folder')} ${folders.pending === 1 ? 'waits' : 'wait'} for your decision`
      + (n > 0 ? ` (${count(n, 'conversation')} not synced)` : ''),
    );
  }
  if (d.lastSeenAt == null) {
    warnings.push('never connected: chat-recall has not run on this computer');
  } else if (now - d.lastSeenAt > STALE_AFTER_MS) {
    warnings.push(`no contact for ${Math.floor((now - d.lastSeenAt) / 86_400_000)} days`);
  }
  // A computer that calls and stores nothing looks fine in every other view.
  if (d.lastSeenAt != null && now - d.lastSeenAt <= STALE_AFTER_MS && !activity) {
    warnings.push('connected, but it has not sent any conversation');
  }
  if (mine.length === 0 && d.lastSeenAt != null) {
    warnings.push('has not said which folders it reads. An old version of chat-recall does not report them');
  }

  // What only the computer knows: the server sees each of these as a good sync.
  // Each line says what is wrong and what it costs.
  if (telemetry) {
    if (telemetry.breakerTrips > 0) {
      const where = telemetry.breakerTripsAllLocal ? 'a server on your own network' : 'a server';
      const streak = telemetry.worstFailureStreak > 0 ? ` (up to ${telemetry.worstFailureStreak} in a row)` : '';
      warnings.push(
        `stopped sending to ${where} ${count(telemetry.breakerTrips, 'time')} after repeated failures${streak}. `
        + 'That server misses the new conversations',
      );
    }
    const rateLimited = telemetry.failuresByClass.rate_limited ?? 0;
    if (rateLimited > 0) {
      warnings.push(`${count(rateLimited, 'upload')} slowed down by the server, so a first sync takes much longer`);
    }
    const auth = telemetry.failuresByClass.auth ?? 0;
    if (auth > 0) {
      warnings.push(`${count(auth, 'upload')} refused, because this computer is not signed in. Run "chat-recall login" on it`);
    }
    const payment = telemetry.failuresByClass.payment_required ?? 0;
    if (payment > 0) {
      warnings.push(
        `${count(payment, 'upload')} refused by the limit of the plan. The sync is paused until next month or a change of plan`,
      );
    }
    const transport = telemetry.failuresByClass.insecure_transport ?? 0;
    if (transport > 0) {
      warnings.push('sends nothing, because the address of the server is not secure (http://)');
    }
    // A class without a sentence of its own still shows.
    const NAMED = new Set(['rate_limited', 'auth', 'payment_required', 'insecure_transport']);
    const others = Object.entries(telemetry.failuresByClass)
      .filter(([cls, n]) => n > 0 && !NAMED.has(cls))
      .sort((a, b) => b[1] - a[1]);
    if (others.length > 0) {
      warnings.push(`could not sync: ${others.map(([cls, n]) => `${failureWords(cls)}, ${count(n, 'time')}`).join('; ')}`);
    }
    if (telemetry.oversizedSessions > 0) {
      notes.push(
        `${count(telemetry.oversizedSessions, 'conversation')} too large to keep the original file `
        + `(largest ${telemetry.oversizedWorstMb} MB). You can still search ${telemetry.oversizedSessions === 1 ? 'it' : 'them'}`,
      );
    }
    if (telemetry.solvedFailures) {
      const { count: n, lastAt } = telemetry.solvedFailures;
      notes.push(`${count(n, 'sync problem')} in the last 7 days, the last one ${ago(now - lastAt)}. The sync works again`);
    }
    // A computer that runs a newer version than the one that failed has updated since.
    const current = d.cliVersion && offeredCli && compareCliVersions(d.cliVersion, offeredCli) >= 0;
    const isSolved = (f: UpdateFailures) => current || (d.cliVersion != null && compareCliVersions(f.version, d.cliVersion) < 0);
    const open = telemetry.updateFailures.filter((f) => !isSolved(f));
    const solved = telemetry.updateFailures.filter(isSolved);
    const total = (list: UpdateFailures[]) => list.reduce((sum, f) => sum + f.count, 0);
    if (open.length > 0) {
      const { lastMessage } = open.reduce((a, b) => (b.lastAt > a.lastAt ? b : a));
      warnings.push(
        `could not update itself ${count(total(open), 'time')}. Run "chat-recall update" on it`
        + (lastMessage ? `. The last error: ${lastMessage.trim().replace(/\.$/, '')}` : ''),
      );
    }
    if (solved.length > 0) {
      const lastAt = Math.max(...solved.map((f) => f.lastAt));
      notes.push(`${count(total(solved), 'failed update')} in the last 7 days, the last one ${ago(now - lastAt)}. It has updated since`);
    }
  }
  // A server with no event store has no counts. The last failure of the device
  // is in `device_state`, so the page still names it.
  if (!telemetry && state?.lastFailureAt != null && now - state.lastFailureAt <= TELEMETRY_WINDOW_MS) {
    const why = state.lastFailureClass ? failureWords(state.lastFailureClass) : state.lastFailureKind.replace(/_/g, ' ');
    warnings.push(`last problem, ${ago(now - state.lastFailureAt)}: ${why}`);
  }
  // A computer with old code misses every later fix, and its own reports cannot
  // say so. The yardstick is the version that this server ships.
  if (d.cliVersion && offeredCli && compareCliVersions(d.cliVersion, offeredCli) < 0) {
    warnings.push(`runs version ${d.cliVersion}. The current version is ${offeredCli}`);
  }

  return {
    deviceId: d.deviceId,
    os: d.os,
    cliVersion: d.cliVersion,
    lastSeenAt: d.lastSeenAt,
    lastSyncAt: activity?.lastSyncAt ?? null,
    sessions: activity?.sessions ?? 0,
    folders,
    warnings,
    notes,
    ...(telemetry ? { telemetry } : {}),
  };
}

/** The words of a failure class of the collector. */
const FAILURE_WORDS: Record<string, string> = {
  refused: 'no server answered', dns: 'the server name was not found', timeout: 'the server took too long',
  rate_limited: 'the server slowed it down', auth: 'not signed in', payment_required: 'the limit of the plan',
};
const failureWords = (cls: string): string => FAILURE_WORDS[cls] ?? cls.replace(/_/g, ' ');

function ago(ms: number): string {
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 1) return 'less than an hour ago';
  const [n, unit] = hours < 48 ? [hours, 'hour'] : [Math.floor(hours / 24), 'day'];
  return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
}

/**
 * Compare two dotted release numbers. -1 / 0 / 1, numeric per segment.
 *
 * Deliberately small and local: the only versions it ever sees are this
 * product's own `major.minor.patch`, and a string compare gets 0.5.9 vs 0.5.30
 * wrong — which is exactly the drift this is here to catch. A non-numeric
 * segment (a `-rc1` suffix, a `dev` build) compares as 0, so an unparseable
 * version never produces a false warning.
 */
export function compareCliVersions(a: string, b: string): number {
  const seg = (v: string): number[] => v.trim().replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  const [x, y] = [seg(a), seg(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** How far back a device's self-reported telemetry is worth believing. */
const TELEMETRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** The points of the scan-time trend of one device. */
const RECENT_SCANS = 12;

const EMPTY_TELEMETRY: DeviceTelemetry = {
  breakerTrips: 0, failuresByClass: {}, worstFailureStreak: 0, breakerTripsAllLocal: false,
  solvedFailures: null, updateFailures: [], oversizedSessions: 0, oversizedWorstMb: 0, rssPeakMb: null, lastScanMs: null, recentScanMs: [],
};

/** The measurement `name` of an event in ClickHouse, as a whole number. */
const measured = (name: string): string => `toInt64(JSONExtractFloat(properties, 'data', '${name}'))`;
const DEVICE = `JSONExtractString(properties, 'device_id')`;
// A device can send a report late, so `ts` decides. `event_time` is never before it, and the table is ordered by it.
const IN_WINDOW = `user_id = {tenant:String} AND event_time >= fromUnixTimestamp64Milli({since:Int64})
         AND JSONExtractInt(properties, 'ts') >= {since:Int64}`;

const TS = `JSONExtractInt(properties, 'ts')`;
/**
 * The time of the last sync of each device that reached every target. It ends the
 * failures before it. A walk that reached one target and lost another ends none.
 */
const LAST_GOOD_SYNC = `
      SELECT ${DEVICE} AS device, max(${TS}) AS good_at
        FROM events
       WHERE ${IN_WINDOW} AND device <> '' AND name = 'sync_walk'
         AND JSONHas(properties, 'data', 'failedTargets')
         AND ${measured('failedTargets')} = 0 AND ${measured('skippedTargets')} = 0
       GROUP BY device`;

/**
 * Per-device collector telemetry, counted in ClickHouse (data/client-events.ts).
 * A server with no event store has none.
 *
 * Grouped in SQL, because a busy tenant has tens of thousands of rows and the
 * interesting values are counts and maxima.
 */
export async function collectorTelemetryByDevice(tenant: string): Promise<Map<string, DeviceTelemetry>> {
  const out = new Map<string, DeviceTelemetry>();
  if (!eventStore()) return out;
  const params = { tenant, since: Date.now() - TELEMETRY_WINDOW_MS };
  // Failure classes are a second grouping (by device AND class): the set of
  // classes grows, and a new class needs no change here.
  const [rows, byClass, updates] = await Promise.all([
    clickhouseRows(`
      SELECT ${DEVICE} AS device,
             -- DISTINCT SESSIONS. The report repeats on every walk while a transcript
             -- stays oversized, and a count of the events showed one 117MB session as
             -- 38 of them. dedupeKey is a non-reversible per-session mark. A collector
             -- that predates it sends none, and those rows fall back to size+tool.
             uniqExactIf(
               if(JSONHas(properties, 'data', 'dedupeKey'),
                  JSONExtractString(properties, 'data', 'dedupeKey'),
                  concat(if(JSONHas(properties, 'data', 'mb'), toString(${measured('mb')}), '?'),
                         ':', JSONExtractString(properties, 'tool'))),
               name = 'oversized_session') AS oversized,
             maxIf(${measured('mb')}, name = 'oversized_session') AS oversized_worst_mb,
             countIf(name = 'sync_walk' AND JSONHas(properties, 'data', 'rssPeakMb')) AS rss_reports,
             maxIf(${measured('rssPeakMb')}, name = 'sync_walk') AS rss_peak_mb,
             arrayMap(x -> x.2, arraySlice(arraySort(groupArrayIf(
               (JSONExtractInt(properties, 'ts'), ${measured('scanMs')}),
               name = 'sync_walk' AND JSONHas(properties, 'data', 'scanMs'))), -${RECENT_SCANS})) AS recent_scan_ms
        FROM events
       WHERE ${IN_WINDOW} AND device <> ''
       GROUP BY device`, params),
    clickhouseRows(`
      SELECT f.device AS device, f.error_class AS error_class,
             countIf(f.at > g.good_at) AS open,
             countIf(f.at <= g.good_at) AS solved,
             maxIf(f.at, f.at <= g.good_at) AS solved_at,
             countIf(f.name = 'breaker_trip' AND f.at > g.good_at) AS trips,
             -- The collector reports local:1 for a private/LAN target. The count of
             -- the other trips lets the warning say "a server on your own network".
             countIf(f.name = 'breaker_trip' AND f.at > g.good_at AND f.local <> 1) AS trips_remote,
             -- The streak is where the severity lives: 828 trips against one target
             -- with a run of 109 consecutive failures is ONE box that is off.
             maxIf(f.failures, f.at > g.good_at) AS streak
        FROM (
          SELECT ${DEVICE} AS device, name, ${TS} AS at,
                 if(JSONExtractString(properties, 'data', 'errorClass') = '', 'other',
                    JSONExtractString(properties, 'data', 'errorClass')) AS error_class,
                 ${measured('local')} AS local, ${measured('failures')} AS failures
            FROM events
           WHERE ${IN_WINDOW} AND device <> ''
             AND name IN ('target_failure', 'breaker_trip', 'sync_error', 'auth_error')
        ) AS f
        -- A device with no good sync gets good_at 0, so each of its failures is open.
        LEFT JOIN (${LAST_GOOD_SYNC}) AS g ON f.device = g.device
       GROUP BY f.device, f.error_class`, params),
    clickhouseRows(`
      SELECT ${DEVICE} AS device, JSONExtractString(properties, 'cli_version') AS version,
             count() AS n, max(${TS}) AS last_at,
             argMax(JSONExtractString(properties, 'message'), ${TS}) AS last_message
        FROM events
       WHERE ${IN_WINDOW} AND device <> '' AND name IN ('auto_update_failed', 'auto_update_skipped')
       GROUP BY device, version`, params),
  ]);

  for (const r of rows) {
    const recentScanMs = (r.recent_scan_ms as unknown[]).map(Number);
    out.set(String(r.device), {
      ...EMPTY_TELEMETRY,
      failuresByClass: {},
      updateFailures: [],
      oversizedSessions: Number(r.oversized),
      oversizedWorstMb: Number(r.oversized_worst_mb),
      rssPeakMb: Number(r.rss_reports) ? Number(r.rss_peak_mb) : null,
      lastScanMs: recentScanMs.at(-1) ?? null,
      recentScanMs,
    });
  }
  const entryOf = (device: unknown): DeviceTelemetry => {
    const id = String(device);
    const entry = out.get(id) ?? { ...EMPTY_TELEMETRY, failuresByClass: {}, updateFailures: [] };
    out.set(id, entry);
    return entry;
  };
  const remoteTrips = new Map<DeviceTelemetry, number>();
  for (const r of byClass) {
    const entry = entryOf(r.device);
    if (Number(r.open) > 0) entry.failuresByClass[String(r.error_class)] = Number(r.open);
    entry.worstFailureStreak = Math.max(entry.worstFailureStreak, Number(r.streak));
    entry.breakerTrips += Number(r.trips);
    remoteTrips.set(entry, (remoteTrips.get(entry) ?? 0) + Number(r.trips_remote));
    if (Number(r.solved) > 0) {
      entry.solvedFailures = {
        count: (entry.solvedFailures?.count ?? 0) + Number(r.solved),
        lastAt: Math.max(entry.solvedFailures?.lastAt ?? 0, Number(r.solved_at)),
      };
    }
  }
  for (const [entry, remote] of remoteTrips) entry.breakerTripsAllLocal = entry.breakerTrips > 0 && remote === 0;
  for (const r of updates) {
    entryOf(r.device).updateFailures.push({
      version: String(r.version), count: Number(r.n), lastAt: Number(r.last_at), lastMessage: String(r.last_message),
    });
  }
  return out;
}

/**
 * Fleet-wide shape, not per device: the numbers that answer "how long does a
 * sync take for a real customer" rather than "how is this laptop".
 *
 * These lived briefly on a separate /api/client-events/health endpoint that
 * nothing ever called — built before I noticed FleetHealth already owned this
 * question. Unused endpoints rot, so the aggregate moved into the route the UI
 * actually fetches and the endpoint was deleted.
 */
export interface FleetTelemetrySummary {
  walks: number;
  scanMsP50: number | null;
  scanMsP95: number | null;
  rssPeakMbMax: number | null;
  /** CLI versions in use, most-deployed first. */
  versions: Array<{ version: string; devices: number }>;
}

export async function fleetTelemetrySummary(tenant: string): Promise<FleetTelemetrySummary | null> {
  if (!eventStore()) return null;
  try {
    const params = { tenant, since: Date.now() - TELEMETRY_WINDOW_MS };
    const [walks, versions] = await Promise.all([
      clickhouseRows(`
        SELECT count() AS walks,
               arraySort(groupArray(${measured('scanMs')})) AS scans,
               scans[greatest(1, toUInt32(ceil(0.5 * length(scans))))]  AS p50,
               scans[greatest(1, toUInt32(ceil(0.95 * length(scans))))] AS p95,
               countIf(JSONHas(properties, 'data', 'rssPeakMb')) AS rss_reports,
               max(${measured('rssPeakMb')}) AS rss_max
          FROM events
         WHERE ${IN_WINDOW} AND name = 'sync_walk' AND JSONHas(properties, 'data', 'scanMs')`, params),
      clickhouseRows(`
        SELECT JSONExtractString(properties, 'cli_version') AS version, uniqExact(${DEVICE}) AS devices
          FROM events
         WHERE ${IN_WINDOW} AND version <> ''
         GROUP BY version ORDER BY devices DESC LIMIT 10`, params),
    ]);
    const r = walks[0];
    if (!r || Number(r.walks) === 0) return null;
    return {
      walks: Number(r.walks),
      scanMsP50: Number(r.p50),
      scanMsP95: Number(r.p95),
      rssPeakMbMax: Number(r.rss_reports) ? Number(r.rss_max) : null,
      versions: versions.map((v) => ({ version: String(v.version), devices: Number(v.devices) })),
    };
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, 'the page shows no fleet telemetry: ClickHouse did not answer');
    return null;
  }
}

const router = express.Router();

/** A device is stale when we have not heard from it in this long. Chosen to be
 *  well beyond the 15-minute heartbeat plus a laptop being shut for a weekend,
 *  so a warning means something rather than crying wolf on a Monday. */
const STALE_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

interface ReportedSource {
  id: string; tool: string; path: string; sessions: number;
  isPrimary?: boolean; decision?: string; device?: string;
}

/**
 * What a device's own collector reported about itself, from its events in ClickHouse.
 *
 * Everything above is what the SERVER can see about a device. This is what only
 * the device knows: that its uploads are being rate-limited, that a sync target
 * has been failing long enough to be skipped, that sessions are too large to
 * archive. Those are invisible from the server side — the walk still completes,
 * rows still arrive — which is exactly the class of silent failure this endpoint
 * exists to surface.
 */
export interface DeviceTelemetry {
  /**
   * Breaker INCIDENTS since the last good sync — a target going from working to given up
   * on. Not attempts: the collector re-opens a tripped breaker on every walk, so
   * counting those measured how long a box stayed off, not how often anything
   * broke. See BreakerVerdict.tripped in the collector.
   */
  breakerTrips: number;
  /** Target failures since the last good sync, by class (rate_limited, dns, timeout, …). */
  failuresByClass: Record<string, number>;
  /** Longest run of consecutive failures for one target since the last good sync. */
  worstFailureStreak: number;
  /**
   * True when every counted breaker trip was against a private/LAN address.
   *
   * The difference between "your laptop cannot reach the hosted service" and
   * "the box in your study is switched off", which a count alone cannot express.
   *
   * Scoped to the TRIPS on purpose. Computed across all failure kinds instead, a
   * single stray failure against a public host — one in a thousand, on a device
   * whose 828 trips were every one of them a LAN box — flipped it to false and
   * took the useful half of the sentence with it.
   */
  breakerTripsAllLocal: boolean;
  /** The failures of the window that a later good sync ended. */
  solvedFailures: { count: number; lastAt: number } | null;
  /** Self-updates that failed or were refused in the window, for each version that tried. */
  updateFailures: UpdateFailures[];
  /** DISTINCT sessions skipped from the raw archive for exceeding the ceiling. */
  oversizedSessions: number;
  /** Largest such session, in MB — how far past the ceiling this device goes. */
  oversizedWorstMb: number;
  /** Peak RSS the collector reported, MB. */
  rssPeakMb: number | null;
  /** Most recent walk's scan time, ms. */
  lastScanMs: number | null;
  /**
   * The last few walks' scan times, OLDEST FIRST, for a trend.
   *
   * A single current value cannot answer the question a reader actually has —
   * "is this getting worse?" — and p50/p95 across the fleet cannot answer it for
   * ONE machine. Twelve points is the stat-tile sparkline length; ordered for
   * drawing so the UI does no reversing.
   */
  recentScanMs: number[];
}

/** The failed self-updates of one installed version. */
export interface UpdateFailures { version: string; count: number; lastAt: number; lastMessage: string }

export interface DeviceHealth {
  deviceId: string;
  os: string | null;
  cliVersion: string | null;
  lastSeenAt: number | null;
  /** Newest session this device has stored, which is the real "is data arriving". */
  lastSyncAt: number | null;
  sessions: number;
  folders: { syncing: number; pending: number; declined: number };
  /** Plain-language problems, most important first. Empty means healthy. */
  warnings: string[];
  /** Facts that need no action: solved problems and conversations over the size limit. */
  notes: string[];
  /** Present only when the device reported telemetry (paid plan + consent). */
  telemetry?: DeviceTelemetry;
}

router.get('/fleet', async (req, res) => {
  const tenant = (req as any).tenant || process.env.CHAT_RECALL_TENANT || 'default';
  const cp = await createControlPlane();
  const store = await createStore();
  try {
    const [devices, activity, sourcesRaw, telemetry, fleetTelemetry, states] = await Promise.all([
      cp.listAgentTokens(tenant),
      store.sessionCountsByDevice?.() ?? Promise.resolve([]),
      cp.getTenantSetting(tenant, 'sync_sources'),
      // Best-effort: a tenant on a free plan reports none, and the panel then
      // shows what the server can see on its own.
      collectorTelemetryByDevice(tenant).catch((err: unknown) => {
        log.warn({ err: err instanceof Error ? err.message : String(err) }, 'the page shows no device telemetry: ClickHouse did not answer');
        return new Map<string, DeviceTelemetry>();
      }),
      fleetTelemetrySummary(tenant),
      openPgPool().then((pool) => readDeviceStates(pool, tenant)).catch((err: unknown) => {
        log.warn({ err: err instanceof Error ? err.message : String(err) }, 'the page shows no last failure: device_state did not answer');
        return [] as DeviceStateRow[];
      }),
    ]);

    let reported: ReportedSource[] = [];
    if (sourcesRaw) { try { reported = JSON.parse(sourcesRaw) || []; } catch { /* corrupt → none */ } }
    if (!Array.isArray(reported)) reported = [];

    const byDevice = new Map<string, { sessions: number; lastSyncAt: number }>();
    for (const row of activity as Array<{ device: string | null; sessions: number; lastIndexedAt: number }>) {
      if (row.device) byDevice.set(row.device, { sessions: row.sessions, lastSyncAt: row.lastIndexedAt });
    }

    const stateOf = new Map(states.map((s) => [s.deviceId, s]));
    const now = Date.now();
    const live = devices.filter((d) => !d.revoked);
    // What this server ships is what a device would install, so it is the right
    // yardstick for "is this machine current" — not the newest version any
    // device happens to report, which drifts with whoever updated by hand.
    const offeredCli = cliRelease()?.version ?? null;
    const out: DeviceHealth[] = live.map((d) =>
      classifyDevice(d, byDevice.get(d.deviceId) ?? null, reported, now, telemetry.get(d.deviceId), offeredCli, stateOf.get(d.deviceId)));

    out.sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0));

    res.json({
      devices: out,
      summary: {
        devices: out.length,
        healthy: out.filter((d) => d.warnings.length === 0).length,
        needsAttention: out.filter((d) => d.warnings.length > 0).length,
        pendingFolders: out.reduce((n, d) => n + d.folders.pending, 0),
        // Sessions with no device attribution: the pre-attribution backlog. Shown
        // so a big number here is not mistaken for a device having lost data.
        unattributedSessions: (activity as Array<{ device: string | null; sessions: number }>)
          .filter((r) => !r.device).reduce((n, r) => n + r.sessions, 0),
      },
      // Null when no device has reported telemetry — a free plan, opted out, or
      // an older CLI. The panel omits the row rather than showing zeros.
      fleetTelemetry,
    });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'fleet health failed' });
  } finally {
    await store.close();
    await cp.close?.();
  }
});

export default router;
