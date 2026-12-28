/**
 * Server-side secret re-scan — defence in depth for the one gap the client-side
 * model necessarily leaves.
 *
 * Detection has to happen on the client: the server never receives unredacted
 * text, so it cannot find what the client's redactor didn't. The corollary is
 * that a device running an OLD CLI — or one whose rules simply missed a shape —
 * ships us text with a live credential still in it. That text then sits in
 * Postgres in cleartext, and nothing else in the system would ever notice.
 *
 * So the server re-runs TODAY's builtin rules over text it ALREADY holds (the
 * stored, supposedly-redacted envelope). Anything it finds is by definition a
 * client-side miss. That is worth three things:
 *   1. a finding, so it shows in the Security view (detector = SERVER_DETECTOR,
 *      insert-only, never retracted by that same client's next sync);
 *   2. an alert, because the secret is in our database and needs rotating;
 *   3. a signal that the device should upgrade.
 *
 * What this is NOT: a replacement for client-side scanning, and not a way to
 * find secrets in raw transcripts. It sees only post-redaction text, so it can
 * only catch what leaked THROUGH redaction — which is exactly the failure mode
 * that would otherwise be invisible.
 *
 * The scan writes no raw secret anywhere: findings carry the same last-4 mask
 * as every other detector.
 */
import { createStore, createControlPlane, runWithTenant, RAW_PARSE_MAX_BYTES } from '../imports.js';
import { scanRulesVersion, scanTextForFindings } from '@chat-recall/engine/core/secret-redactor.js';
import { SERVER_DETECTOR } from '@chat-recall/engine/core/secret-detectors.js';
import { dropFuzzyFindings } from '@chat-recall/engine/core/secret-precision.js';
import { notifyVerifiedSecrets, type VerifiedHit } from './notify.js';
import { holdPass } from './sweep-lease.js';
import type { Leases } from '../data/shared-counters.js';
import { sizeBatches, BATCH_BYTES } from '../util/size-batches.js';
import { createLogger } from '@chat-recall/engine/core/logger.js';

const log = createLogger('secret-rescan');

// pg.Pool throws this immediately on every query once pool.end() has started.
// Stop the sweep immediately on the first one instead of logging per session.
const POOL_ENDED_RE = /cannot use a pool after calling end/i;
function isPoolEndedError(err: unknown): boolean {
  return err instanceof Error && POOL_ENDED_RE.test(err.message);
}

type Store = Awaited<ReturnType<typeof createStore>>;

/** Bytes of stored text scanned per session. The regex pass is linear, but a
 *  sweep runs across every session of every tenant, so bound the tail. */
const MAX_TEXT_BYTES = 4 * 1024 * 1024;

export interface RescanSessionResult {
  sessionId: string;
  /** Findings the client never reported — i.e. redaction misses. */
  missed: number;
  written: number;
  /** The masked misses themselves, so the caller can alert without re-querying. */
  hits: Array<{ rule: string; preview: string }>;
}

export interface RescanResult {
  scanned: number;
  sessionsWithMisses: number;
  written: number;
  alerted: number;
  tenants: number;
  /** Sessions whose stored base is larger than this process unpacks. */
  tooLarge: number;
  /** Another worker holds the pass, so this one read nothing. */
  heldElsewhere?: boolean;
}

/** The text of the messages of one stored body: a whole envelope, its base or one segment. */
function bodyText(body: string): string {
  try {
    const env = JSON.parse(body) as { messages?: Array<{ content?: string }> };
    return (env.messages || []).map((m) => m.content || '').join('\n');
  } catch {
    return ''; // corrupt envelope — self-heal's problem, not ours
  }
}

const lastOf = (text: string): string => (text.length > MAX_TEXT_BYTES ? text.slice(-MAX_TEXT_BYTES) : text);

/**
 * The end of a session's text as the SERVER stores it (already redacted). It reads
 * the base and the segments one at a time, so it holds one body and the text to scan.
 */
async function storedText(store: Pick<Store, 'sessionBodies'>, sessionId: string): Promise<string> {
  let text = '';
  for await (const body of store.sessionBodies(sessionId)) {
    const more = bodyText(body);
    if (more) text = lastOf(text ? `${text}\n${more}` : more);
  }
  return text;
}

/**
 * Re-scan ONE session's stored text. Records only findings the client did not
 * already report for that session (matched on masked preview, so the comparison
 * never needs the raw value). Returns what was missed and written. A caller that
 * has the text already gives it in `read`.
 */
export async function rescanSession(store: Store, sessionId: string, read?: string): Promise<RescanSessionResult> {
  const text = read ?? await storedText(store, sessionId);
  if (!text) return { sessionId, missed: 0, written: 0, hits: [] };

  // Today's builtin rules + any installed server rule pack.
  const hits = dropFuzzyFindings(
    scanTextForFindings(text).map((f) => ({ detector: SERVER_DETECTOR, rule: f.rule, line: f.line, preview: f.preview })),
    (f) => ({ detector: f.detector, rule: f.rule }),
  );
  if (hits.length === 0) return { sessionId, missed: 0, written: 0, hits: [] };

  // A finding the client already reported is not a miss — the client saw the
  // secret pre-redaction and told us about it. Compare on the masked preview:
  // same secret ⇒ same mask, whichever detector found it.
  const known = new Set((await store.secretFindingsForSession(sessionId)).map((f) => f.preview));
  const missed = hits.filter((h) => !known.has(h.preview));
  if (missed.length === 0) return { sessionId, missed: 0, written: 0, hits: [] };

  const { written } = await store.addSecretFindings(sessionId, missed);
  return {
    sessionId, missed: missed.length, written,
    hits: missed.map((m) => ({ rule: m.rule, preview: m.preview })),
  };
}

/** Re-scan a tenant's sessions. `sinceMs` bounds to recently-captured sessions
 *  (0 = full backlog); `limit` caps sessions per run. `changedOnly` reads only the
 *  sessions whose stored text or whose rules changed since their last scan. */
export async function rescanTenant(
  store: Store,
  tenant: string,
  opts: { sinceMs?: number; limit?: number; changedOnly?: boolean; signal?: AbortSignal } = {},
): Promise<Omit<RescanResult, 'tenants'> & { stopped?: boolean }> {
  if (opts.signal?.aborted) {
    return { scanned: 0, sessionsWithMisses: 0, written: 0, alerted: 0, tooLarge: 0, stopped: true };
  }
  const sinceMs = opts.sinceMs ?? 0;
  let rows: Array<{ session_id: string; mtime: number; size: number; mark?: string }>;
  const version = opts.changedOnly ? scanRulesVersion() : '';
  let stored: Map<string, number>;
  try {
    rows = opts.changedOnly ? await store.sessionsToScan(version) : await store.listRawSessionVersions();
    if (sinceMs > 0) rows = rows.filter((r) => (r.mtime || 0) >= sinceMs);
    rows.sort((a, b) => (b.mtime || 0) - (a.mtime || 0)); // freshest first
    if (opts.limit && opts.limit > 0) rows = rows.slice(0, opts.limit);
    stored = await store.sessionContentBytesMany(rows.map((r) => r.session_id));
  } catch (err) {
    if (isPoolEndedError(err)) {
      log.info({ tenant }, 'secret re-scan: database pool ended while listing sessions, stopping pass');
      return { scanned: 0, sessionsWithMisses: 0, written: 0, alerted: 0, tooLarge: 0, stopped: true };
    }
    throw err;
  }

  let scanned = 0, sessionsWithMisses = 0, written = 0, tooLarge = 0;
  let stopped = false;
  const hits: VerifiedHit[] = [];
  // The marks go to the store in groups, so a worker that stops keeps the most of its work.
  const marks = new Map(rows.map((r) => [r.session_id, r.mark]));
  let done: Array<{ session_id: string; mark: string }> = [];
  const storeMarks = async () => { const rows = done; done = []; if (rows.length) await store.markSessionsScanned(version, rows); };
  // One batch of texts is in memory at a time. The pass held the batch before it
  // too, and with batches of 64 MiB the heap of a worker grew in steps of 67 MB up
  // to its limit. A segment counts in the size of the archive, and the base in its own.
  const sized = rows.map((r) => ({ id: r.session_id, size: Math.max(r.size, stored.get(r.session_id) ?? 0) }));
  const batchOf = new Map(sizeBatches(sized).map((b) => [b[0].id, b]));
  /** The texts of the batch, or null when each session of it reads its own. */
  let contents: Map<string, { content: string }> | null = null;
  for (const { id, size } of sized) {
    if (opts.signal?.aborted) { stopped = true; break; }
    scanned++;
    try {
      const batch = batchOf.get(id);
      if (batch) {
        contents = null;
        // A session larger than a batch is read one body at a time.
        if (size <= BATCH_BYTES) contents = await store.getCachedContentStaleMany('session', batch.map((b) => b.id));
      }
      if ((stored.get(id) ?? 0) > RAW_PARSE_MAX_BYTES) { tooLarge++; continue; }
      const text: string | undefined = contents ? lastOf(bodyText(contents.get(id)?.content || '{}')) : undefined;
      contents?.delete(id);
      const res = await rescanSession(store, id, text);
      if (res.missed > 0) {
        sessionsWithMisses++;
        written += res.written;
        // One alert per session is enough to prompt action, and notify.ts's
        // ledger dedupes by preview across runs anyway.
        const first = res.hits[0];
        if (first) {
          hits.push({
            sessionId: id, detector: SERVER_DETECTOR, rule: first.rule,
            preview: first.preview, reason: 'server-rescan',
          });
        }
      }
      const mark = marks.get(id);
      if (mark !== undefined) done.push({ session_id: id, mark });
      if (done.length >= 100) await storeMarks();
    } catch (err) {
      if (isPoolEndedError(err)) {
        log.info({ tenant, scanned, remaining: rows.length - scanned }, 'secret re-scan: database pool ended, stopping pass');
        stopped = true;
        break;
      }
      log.error({ err, session: id }, 'session re-scan failed');
    }
  }

  try { await storeMarks(); } catch (err) {
    if (isPoolEndedError(err)) stopped = true; else log.error({ err, tenant }, 'the marks of the scan were not stored');
  }

  if (tooLarge > 0) log.info({ tenant, tooLarge, maxBytes: RAW_PARSE_MAX_BYTES }, 'secret re-scan: sessions too large to unpack here');

  let alerted = 0;
  if (hits.length > 0 && !stopped && !opts.signal?.aborted) {
    // Never let a webhook problem fail the sweep.
    try { alerted = await notifyVerifiedSecrets(tenant, hits); }
    catch (err) {
      if (isPoolEndedError(err)) {
        log.info({ tenant }, 'secret re-scan: database pool ended during alert, stopping pass');
        stopped = true;
      } else {
        log.error({ err, tenant }, 're-scan alert failed');
      }
    }
  }
  return { scanned, sessionsWithMisses, written, alerted, tooLarge, ...(stopped ? { stopped: true } : {}) };
}

/**
 * Sweep every tenant, same enumeration as the self-heal / vector workers.
 * Excluded tenants via SECRET_RESCAN_EXCLUDE_TENANTS (defaults to the
 * synthetic 'synccheck' tenant, as elsewhere).
 */
export async function rescanAllTenants(opts: { sinceMs?: number; limit?: number; signal?: AbortSignal; leases?: Leases } = {}): Promise<RescanResult> {
  const none = { scanned: 0, sessionsWithMisses: 0, written: 0, alerted: 0, tooLarge: 0, tenants: 0 };
  if (opts.signal?.aborted) return none;
  return await holdPass('secret-rescan', (stillHeld) => scanTenants(opts, stillHeld), opts.leases) ?? { ...none, heldElsewhere: true };
}

async function scanTenants(opts: { sinceMs?: number; limit?: number; signal?: AbortSignal }, stillHeld: () => Promise<boolean>): Promise<RescanResult> {
  const cp = await createControlPlane();
  let tenants: string[] = [];
  try {
    tenants = await cp.listTenants();
  } catch (err) {
    if (isPoolEndedError(err)) {
      log.info('secret re-scan: database pool ended while listing tenants, stopping sweep');
      return { scanned: 0, sessionsWithMisses: 0, written: 0, alerted: 0, tooLarge: 0, tenants: 0 };
    }
    /* fall through to default */
  } finally {
    await cp.close?.();
  }
  if (opts.signal?.aborted) {
    return { scanned: 0, sessionsWithMisses: 0, written: 0, alerted: 0, tooLarge: 0, tenants: 0 };
  }
  if (tenants.length === 0) tenants = [process.env.CHAT_RECALL_TENANT || 'default'];
  const excluded = new Set(
    (process.env.SECRET_RESCAN_EXCLUDE_TENANTS ?? 'synccheck').split(',').map((s) => s.trim()).filter(Boolean),
  );
  tenants = tenants.filter((t) => !excluded.has(t));

  const total: RescanResult = { scanned: 0, sessionsWithMisses: 0, written: 0, alerted: 0, tooLarge: 0, tenants: tenants.length };
  for (const tenant of tenants) {
    if (opts.signal?.aborted || !await stillHeld()) break;
    let stopSweep = false;
    try {
      await runWithTenant(tenant, async () => {
        const store = await createStore();
        try {
          const r = await rescanTenant(store, tenant, { sinceMs: opts.sinceMs, limit: opts.limit, signal: opts.signal, changedOnly: true }); // desk: allow Q-PERF-5 the loop is over tenants, and the row rules of the database let one store read one tenant
          total.scanned += r.scanned;
          total.sessionsWithMisses += r.sessionsWithMisses;
          total.written += r.written;
          total.alerted += r.alerted;
          total.tooLarge += r.tooLarge;
          if (r.stopped || opts.signal?.aborted) stopSweep = true;
          if (r.sessionsWithMisses > 0) {
            log.warn({ tenant, ...r }, 'server re-scan found secrets that got past a client redactor');
          }
        } finally {
          await store.close();
        }
      });
    } catch (err) {
      if (isPoolEndedError(err)) {
        log.info({ tenant }, 'secret re-scan: database pool ended, stopping sweep');
        break;
      }
      throw err;
    }
    if (stopSweep) break;
  }
  return total;
}
