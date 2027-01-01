/**
 * Server-side AI summary generation for synced sessions.
 *
 * The thin collector no longer ships AI summaries — it syncs the raw
 * conversation (the `content_cache` envelope) and structured outcome, but
 * leaves the human-readable summary blank. The read path
 * (getSessionMetadata → recall_summary / recall_smart_resume) is already
 * wired to attach a summary from the metadata cache; this worker is the
 * piece that POPULATES it.
 *
 * `generateMissingSummaries` sweeps indexed sessions whose metadata-cache
 * summary is empty, rebuilds a `SessionContent` from the synced envelope,
 * runs it through a configurable `summarize` function (default: a
 * `SummaryGenerator` built from server env config), and writes the result
 * back to the metadata cache. Failures are recorded in the `summary_errors`
 * table so repeated failures back off instead of being retried every tick.
 *
 * The `summarize` function is injectable specifically so the sweep is
 * testable without a live LLM.
 *
 * Env vars consumed by `serverSummaryConfig()`:
 *   SUMMARY_PROVIDER    — 'claude' | 'gemini-cli' | 'cli' | 'ollama' |
 *                         'openai' | 'openai-compat' | 'ollama-cloud' | 'nvidia'
 *   SUMMARY_API_KEY     — generic key (preferred); falls back to
 *                         ANTHROPIC_API_KEY (claude) / GEMINI_API_KEY (gemini)
 *   SUMMARY_MODEL       — model id for the chosen provider
 *   SUMMARY_BASE_URL    — base URL for OpenAI-compatible providers
 * Returns null from serverSummaryConfig() when no provider is configured,
 * which makes the worker a no-op (summaries stay empty; the structured
 * outcome still renders).
 */

import { directDatabaseUrl } from '@chat-recall/engine/core/store/pg-pool.js';
import {
  createStore,
  createMetadataCache,
  createControlPlane,
  SummaryGenerator,
  type SummaryGeneratorConfig,
  type SessionContent,
  type SourceType,
} from '../imports.js';
import { createLogger } from '@chat-recall/engine/core/logger.js';
import { readCachedBody } from '@chat-recall/engine/core/store/object-store.js';
import { isServerMode } from '../util/mode.js';
import { tenantLimits } from '../util/billing.js';
import { redis } from '../data/clients.js';
import { PgLockLeases } from '../data/pg-lock-leases.js';
import { RedisLeases, type Leases } from '../data/shared-counters.js';

const log = createLogger('summary-worker');

const POOL_ENDED_RE = /cannot use a pool after calling end/i;
function isPoolEndedError(err: unknown): boolean {
  return err instanceof Error && POOL_ENDED_RE.test(err.message);
}

let pgLeases: PgLockLeases | null = null;
/** The sessions that a worker of any replica summarizes now: in Redis, or as locks of Postgres when there is no Redis. */
function summaryLeases(): Leases {
  const shared = redis();
  if (shared) return new RedisLeases(shared, 'summary');
  // The direct address when the deployment has one: a lock belongs to one session.
  const url = directDatabaseUrl() || process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL || '';
  return (pgLeases ??= new PgLockLeases(url, 'summary'));
}

/** Warn once, not once-per-session, when a CLI provider is refused on a server. */
let warnedCliOnServer = false;

/** Provider names accepted from SUMMARY_PROVIDER, mirroring SummaryGeneratorConfig. */
type SummaryProvider = SummaryGeneratorConfig['provider'];

/** `summary_source` tag the metadata cache accepts (see MetadataCache.set). */
type SummarySource = 'original' | 'gemini' | 'claude' | 'ollama' | 'ai';

/**
 * Resolve the summary provider configuration from server env. Returns null
 * when no provider is configured — the caller treats that as "summaries
 * disabled" and skips the sweep entirely.
 *
 * We require SUMMARY_PROVIDER to be set explicitly: defaulting to a provider
 * the operator never opted into would spawn CLI subprocesses or make API
 * calls on a server they didn't intend, so silence (null) is the safe default.
 */
export function serverSummaryConfig(): SummaryGeneratorConfig | null {
  const provider = (process.env.SUMMARY_PROVIDER || '').trim() as SummaryProvider | '';
  if (!provider) return null;

  // CLI-shell providers spawn a local binary (`gemini`, or SUMMARY_CLI_CMD).
  // That binary is never present on a server pod, so selecting one only
  // produces a flood of identical exit-127 failures (one per session, forever).
  // Refuse them in server mode — the operator must pick an API provider
  // (claude / openai-compat / ollama-cloud). Summaries stay empty and the
  // structured outcome still renders. Warn once, not once-per-session.
  if (isServerMode() && (provider === 'gemini-cli' || provider === 'cli')) {
    if (!warnedCliOnServer) {
      warnedCliOnServer = true;
      log.warn(
        { provider },
        `SUMMARY_PROVIDER='${provider}' is a CLI-shell provider and cannot run on a server ` +
          `(no local binary). Summaries disabled — set SUMMARY_PROVIDER=claude (+ANTHROPIC_API_KEY) ` +
          `or an OpenAI-compatible provider to enable server-side summaries.`,
      );
    }
    return null;
  }

  // Generic key first, then the per-provider conventional env so an operator
  // who already exports ANTHROPIC_API_KEY / GEMINI_API_KEY doesn't have to
  // duplicate it under SUMMARY_API_KEY.
  const apiKey =
    process.env.SUMMARY_API_KEY ||
    (provider === 'claude' ? process.env.ANTHROPIC_API_KEY : undefined) ||
    (provider === 'gemini-cli' ? process.env.GEMINI_API_KEY : undefined) ||
    undefined;

  const config: SummaryGeneratorConfig = {
    provider,
    apiKey,
    apiBaseUrl: process.env.SUMMARY_BASE_URL || undefined,
    apiModel: process.env.SUMMARY_MODEL || undefined,
    // claude/gemini providers read the model from their own fields rather
    // than apiModel; pass SUMMARY_MODEL through to both so a single env
    // controls whichever provider is selected.
    claudeModel: process.env.SUMMARY_MODEL || undefined,
    geminiModel: process.env.SUMMARY_MODEL || undefined,
  };
  return config;
}

/** Map a provider to the `summary_source` tag stored alongside the summary. */
export function providerToSource(provider: SummaryProvider): SummarySource {
  switch (provider) {
    case 'gemini-cli':
      return 'gemini';
    case 'claude':
      return 'claude';
    case 'ollama':
      return 'ollama';
    default:
      // openai-compat (axon and friends) and any future provider: a GENERATED
      // summary must never masquerade as 'original' (transcript-lifted) — that
      // made "how many AI summaries exist?" unanswerable from the data and hid
      // the pipeline being broken for weeks. 'ai' = LLM-generated, provider in
      // the worker logs.
      return 'ai';
  }
}

/** Skip retrying a session that has already failed this many times until the
 *  retry window elapses — avoids hammering a misconfigured provider every tick. */
const MAX_SUMMARY_ATTEMPTS = 3;
const RETRY_WINDOW_MS = 24 * 60 * 60 * 1000; // 24h

/**
 * Envelope persisted in content_cache by the conversation route /
 * sync ingest: `{ v, messages: [{ role, content }], subagents }`.
 * `role` is 'user' | 'assistant' | 'summary'; `content` is the rendered
 * turn text. We only need role + content to build a SessionContent.
 */
export interface CachedEnvelope {
  v?: number;
  messages?: Array<{ role?: string; content?: string; origin?: string }>;
  subagents?: unknown[];
}

/**
 * Build a `SessionContent` from a synced conversation envelope. User and
 * assistant turns are enough for SummaryGenerator.buildContext (it reads
 * firstPrompt + the first few user/assistant messages); tools/toolResults
 * aren't synced as a structured set, so they're left empty.
 *
 * Exported so the regenerate-summary route can reuse it for server-mode
 * on-demand regeneration without duplicating the envelope mapping.
 */
export function envelopeToSessionContent(
  sessionId: string,
  envelope: CachedEnvelope,
): SessionContent | null {
  const messages = Array.isArray(envelope.messages) ? envelope.messages : [];
  if (messages.length === 0) return null;

  const userMessages: SessionContent['userMessages'] = [];
  const assistantMessages: SessionContent['assistantMessages'] = [];
  const summaries: string[] = [];
  let firstPrompt = '';
  let line = 0;

  for (const m of messages) {
    line++;
    const text = typeof m.content === 'string' ? m.content : '';
    if (!text) continue;
    if (m.role === 'user') {
      if (m.origin) continue; // harness text is not the person's request
      if (!firstPrompt) firstPrompt = text;
      userMessages.push({ text, lineNumber: line, contentType: 'user' });
    } else if (m.role === 'assistant') {
      assistantMessages.push({ text, lineNumber: line, contentType: 'assistant' });
    } else if (m.role === 'summary') {
      summaries.push(text);
    }
  }

  // Nothing the summarizer can work with (e.g. tool-result-only envelope).
  if (userMessages.length === 0 && assistantMessages.length === 0) return null;

  return {
    sessionId,
    sessionPath: '', // no on-disk path in server mode — content came from sync
    summaries,
    userMessages,
    assistantMessages,
    toolResults: [],
    toolsUsed: new Set<string>(),
    firstPrompt,
    metadata: {
      toolsUsed: [],
      gitBranch: '',
      slug: firstPrompt.slice(0, 80),
      durationMs: 0,
      lastStopReason: '',
      filesModified: [],
      modelsUsed: [],
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      peakContextTokens: 0,
      messageCount: messages.length,
      costUsd: 0,
      metadataVersion: 0,
    },
  };
}

export interface GenerateMissingResult {
  generated: number;
  failed: number;
  skipped: number;
  stopped?: boolean;
}

export interface GenerateMissingOptions {
  /** Max sessions to attempt this sweep. Keeps each tick bounded. */
  limit?: number;
  /**
   * Tenant to scope the store/cache to. Sessions are RLS-partitioned per
   * tenant; with no tenant the store resolves the default, which on a hosted
   * install holds zero sessions — so the sweep MUST be told which tenant to
   * walk (see sweepAllTenants). Omitted ⇒ default tenant (self-host single-user).
   */
  tenant?: string;
  /**
   * How many summaries to generate concurrently. gemma4 generation is slow on
   * CPU (~15-40s each), so sequential generation can't keep up with a backlog.
   * Concurrent requests are load-balanced across the OVMS summaries replicas
   * (KEDA-scaled). Default 1 (safe for rate-limited hosted APIs). Per tenant.
   */
  concurrency?: number;
  /**
   * Per-summary hard timeout (ms). A stalled generation must not pin a
   * concurrency slot forever; abandon it (recorded as a failure → backed off)
   * so the slot frees for the next session.
   */
  timeoutMs?: number;
  /**
   * Summarizer. Injectable so the sweep is testable without a real LLM.
   * Defaults to a SummaryGenerator built from `serverSummaryConfig()`.
   * When no provider is configured AND no override is supplied, the sweep
   * is a no-op (returns all-zero counts).
   */
  summarize?: (content: SessionContent) => Promise<string>;
  /**
   * Max REAL (LLM) summaries to produce this sweep for the tenant — the rate cap.
   * Free first_prompt fallbacks for trivial sessions are NOT counted/capped.
   * Omitted/Infinity ⇒ uncapped. Set by generateMissingSummariesAllTenants from
   * the per-tenant hourly/monthly quota (server-side; never in the published CLI).
   */
  maxReal?: number;
  /** Cooperative cancellation signal (e.g. server graceful shutdown). */
  signal?: AbortSignal;
  /** The leases of the replicas. Default: Redis, or locks of Postgres when there is no Redis. */
  leases?: Leases;
  /** The pause between two repairs of the 'too_short' marks of a tenant. Default: REPAIR_EVERY_MS. */
  repairEveryMs?: number;
}

/**
 * The pause between two repairs of the 'too_short' marks of a tenant, in each worker.
 * The repair reads the metadata of every session with that mark. In each sweep, on 2027-01-01,
 * it made the claim take 50 ms and run 1,200 times an hour. A new process repairs in its first sweep.
 */
export const REPAIR_EVERY_MS = 10 * 60 * 1000;
const repairedAt = new Map<string, number>();

/**
 * Generate summaries for indexed sessions that don't have one yet.
 *
 * For each candidate (up to `limit`):
 *   1. Skip if it already has a non-empty cached summary.
 *   2. Skip (back off) if it has failed >= MAX_SUMMARY_ATTEMPTS within the
 *      retry window.
 *   3. Load the synced envelope from content_cache; skip if absent (nothing
 *      to summarize from yet).
 *   4. Build SessionContent, call `summarize`, write the summary back.
 *   5. On failure, record the error and continue — one bad session must
 *      never abort the whole sweep.
 */
export async function generateMissingSummaries(
  opts: GenerateMissingOptions = {},
): Promise<GenerateMissingResult> {
  if (opts.signal?.aborted) return { generated: 0, failed: 0, skipped: 0, stopped: true };
  const limit = Math.max(1, opts.limit ?? 25);
  const tenant = opts.tenant || process.env.CHAT_RECALL_TENANT || 'default';

  // Free tenants never receive AI summaries — the summary is one of the two
  // metered upstream costs (the hosted gateway bills per call). Checked BEFORE
  // any claim, so a skipped tenant burns no lease and no LLM budget. On
  // self-host tenantLimits() is FULL_LIMITS, so this is a no-op there. One
  // debug line per sweep per tenant, never per session.
  if (!(await tenantLimits(tenant)).summaries) {
    log.debug({ tenant }, 'summary sweep: plan has no summaries — tenant skipped');
    return { generated: 0, failed: 0, skipped: 0 };
  }

  // Resolve the default summarizer once. If no provider is configured and the
  // caller didn't inject one, there's nothing to do.
  let summarize = opts.summarize;
  let summarySource: SummarySource = 'original';
  if (!summarize) {
    const config = serverSummaryConfig();
    if (!config) return { generated: 0, failed: 0, skipped: 0 };
    const generator = new SummaryGenerator(config);
    summarize = (content: SessionContent) => generator.generate(content);
    summarySource = providerToSource(config.provider);
  }

  const concurrency = Math.max(1, opts.concurrency ?? 1);
  const timeoutMs = Math.max(1000, opts.timeoutMs ?? 120000);
  let generated = 0;
  let failed = 0;
  const skipped = 0;
  const now = Date.now();

  // Per-summary hard timeout: a stalled generation must not pin a concurrency
  // slot forever. Race the summarize call against a timer.
  const summarizeBounded = async (content: SessionContent): Promise<string> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`summary timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    try {
      return await Promise.race([summarize!(content), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  // The sqlite store (unit-test path only) has no FOR UPDATE … SKIP LOCKED and
  // no concurrent replicas, and its backlog is tiny — use the simple store-scan
  // there. The Postgres work queue below is the server/cloud path that actually
  // drains a large backlog. resolveBackend() throws on an unset/unknown env, so
  // this can never silently fall into the scan path on a misconfigured server.
  const { resolveBackend } = await import('@chat-recall/engine/core/store/index.js');
  if (resolveBackend() !== 'postgres') {
    return summarizeViaScan(opts, summarize, summarySource, summarizeBounded, limit, concurrency, now);
  }

  // LEASE-BASED WORK QUEUE — the worker NEVER holds a DB transaction or row lock
  // across the (multi-second) LLM call. Per tick:
  //   (1) CLAIM in a SHORT tx: pull pending rows (SKIP LOCKED), resolve trivial
  //       sessions to first_prompt INLINE (free, no LLM), and take a
  //       LEASE on the real ones — then COMMIT (locks released in ms).
  //   (2) Run the LLM for the leased rows OUTSIDE any transaction, bounded by a
  //       FIXED concurrency semaphore (no AIMD — provider-sized, predictable).
  //   (3) Write each summary in its OWN short tx, then release the lease.
  // A crashed worker's lease simply expires after SUMMARY_LEASE_MS
  // and another worker re-claims the row — nothing strands. Safe across N
  // replicas (SKIP LOCKED + lease). Provider-agnostic: the LLM is just
  // summarizeBounded; swapping OVMS ↔ Ollama Cloud ↔ OpenAI changes nothing here.
  const { openPgPool, tenantTx, tenantQuery } = await import('@chat-recall/engine/core/store/pg-pool.js');
  const pool = await openPgPool(process.env.DATABASE_URL || '');
  const retryFloor = now - RETRY_WINDOW_MS;
  // Attempts must be SPACED, not just counted: the claim loop re-claims a
  // released row in the SAME tick, so a transient failure ("no synced content"
  // while the CLI is still uploading content_cache) burned all
  // MAX_SUMMARY_ATTEMPTS within one second and parked the session for the full
  // 24h retry window. Any failure inside the backoff window defers the row.
  const backoffFloor = now - Math.max(60_000, Number(process.env.SUMMARY_RETRY_BACKOFF_MS) || 10 * 60_000);
  // Lease length: long enough for the slowest summary (LLM timeout + margin),
  // short enough that a crashed worker's rows are retried promptly.
  const LEASE_MS = Math.max(60_000, Number(process.env.SUMMARY_LEASE_MS) || 5 * 60_000);
  const leases = opts.leases ?? summaryLeases();
  // Generic size triage: a session with very few turns has nothing to compress —
  // its first prompt already captures intent. Resolve those to first_prompt
  // WITHOUT an LLM call. Turn count alone is NOT enough: a session with one
  // user turn can fan out to subagents and produce tens of thousands of output
  // tokens (real work, deserves a real summary), so a session is trivial only
  // when it has few turns AND little generated output.
  const SHORT_TURN_MAX = Math.max(0, Number(process.env.SUMMARY_MIN_TURNS) || 4);
  const TRIVIAL_MAX_OUT = Math.max(0, Number(process.env.SUMMARY_TRIVIAL_MAX_OUTPUT_TOKENS) || 2000);
  // Claim more than we process concurrently so the LLM pool never starves between
  // claims; the fixed concurrency is the real throttle.
  const CLAIM_BATCH = Math.max(concurrency * 4, 64);
  // Per-tenant rate cap on REAL LLM summaries (free first_prompt fallbacks are
  // never capped). Infinity ⇒ uncapped (self-host / default).
  const maxReal = Number.isFinite(opts.maxReal as number) ? Math.max(0, opts.maxReal as number) : Infinity;
  let realGenerated = 0;
  const TICK_CAP = Math.max(limit, 200); // safety bound on sessions touched per tick
  let totalSeen = 0;
  let budgetExhausted = false;
  let stopped = false;

  const stopForPoolEnd = (where: string): void => {
    if (!stopped) {
      stopped = true;
      log.info({ tenant, where }, 'summary worker: database pool ended, stopping pass');
    }
  };

  // Persist ONE finished job in its own short tx — no lock held across the LLM.
  const persist = async (o: { id: string; ok: boolean; summary?: string; source?: string; err?: string }): Promise<void> => {
    if (o.ok) {
      await tenantTx(pool, tenant, async (c: any) => {
        await c.query(
          `UPDATE session_metadata SET summary=$3, summary_source=$4, indexed_at=$5 WHERE tenant=$1 AND session_id=$2`,
          [tenant, o.id, o.summary, o.source, Date.now()]);
        await c.query(`DELETE FROM summary_errors WHERE tenant=$1 AND session_id=$2`, [tenant, o.id]);
      });
      generated++;
    } else {
      await tenantTx(pool, tenant, async (c: any) => {
        // The claim query defers the row until the per-attempt backoff elapses
        // (and parks it for RETRY_WINDOW once attempt_count reaches MAX).
        await c.query(
          `INSERT INTO summary_errors (tenant,session_id,error,attempt_count,first_failed_at,last_failed_at)
                VALUES ($1,$2,$3,1,$4,$4)
           ON CONFLICT (tenant,session_id) DO UPDATE SET error=excluded.error,
                 attempt_count=summary_errors.attempt_count+1, last_failed_at=excluded.last_failed_at`,
          [tenant, o.id, String(o.err).slice(0, 500), Date.now()]);
      });
      // summary_errors is the retry ledger, but ops can't read prod tables —
      // the reason must also reach the logs or `failed:N` is undiagnosable.
      log.warn({ tenant, sessionId: o.id, err: String(o.err).slice(0, 300) }, 'summary generation failed');
      failed++;
    }
    // After the commit, so another worker never claims the row before its result
    // is there. A lease that stays because Redis gave no answer expires.
    await leases.release(tenant, [o.id]).catch((err) => {
      log.warn({ tenant, sessionId: o.id, err: err instanceof Error ? err.message : String(err) }, 'summary lease not released, it expires');
    });
  };

  // The sessions that another replica holds, found in this sweep. The next claim
  // leaves them out, so it reads the sessions behind them.
  const elsewhere = new Set<string>();
  const repair = now - (repairedAt.get(tenant) ?? 0) >= (opts.repairEveryMs ?? REPAIR_EVERY_MS);
  // Without the repair, the claim reads only idx_session_metadata_pending.
  const claimable = repair
    ? `(sm.summary = ''
                OR (sm.summary_source = 'too_short'
                    AND (COALESCE(NULLIF(mm.extra_json::jsonb ->> 'messageCount', '')::int, 999) > $7
                      OR COALESCE(NULLIF(mm.extra_json::jsonb ->> 'outputTokens', '')::bigint, 0) >= $8)))`
    : `sm.summary = ''`;
  while (totalSeen < TICK_CAP && !budgetExhausted && !stopped && !opts.signal?.aborted) {
    // (1) CLAIM (short tx) — resolve trivial inline, lease the real ones.
    let claim: { real: string[]; seen: number };
    // With no answer from the leases, another replica can hold a session, so this
    // sweep claims nothing and the next one tries again.
    let held: string[];
    try {
      held = await leases.held(tenant);
    } catch (err) {
      log.warn({ tenant, err: err instanceof Error ? err.message : String(err) }, 'summary worker: no answer from the leases, stopping pass');
      stopped = true;
      break;
    }
    let taken: string[] = [];
    try {
      claim = await tenantTx(pool, tenant, async (client: any) => {
        // Claim (a) unsummarized sessions, and (b) sessions a PREVIOUS triage
        // stamped 'too_short' that no longer satisfy the trivial rule (e.g. the
        // rule gained the output-tokens dimension, or metadata was re-synced
        // with real counts). (b) makes misclassifications self-heal on the next
        // repair (REPAIR_EVERY_MS) — no one-off backfill scripts, ever.
        const rows: any[] = (await client.query(
          `SELECT sm.session_id,
                  COALESCE(NULLIF(mm.extra_json::jsonb ->> 'messageCount', '')::int, 999) AS msg_count,
                  COALESCE(NULLIF(mm.extra_json::jsonb ->> 'outputTokens', '')::bigint, 0) AS out_tokens
             FROM session_metadata sm
             LEFT JOIN memory_metadata mm
               ON mm.tenant = sm.tenant AND mm.id = sm.session_id
                  AND mm.source_type = 'session' AND mm.extra_json LIKE '{%'
            WHERE sm.tenant = $1
              AND ${claimable}
              AND sm.session_id <> ALL($5::text[])
              AND NOT EXISTS (
                SELECT 1 FROM summary_errors e
                 WHERE e.tenant = sm.tenant AND e.session_id = sm.session_id
                   AND ((e.attempt_count >= $3 AND e.last_failed_at > $4)
                     OR e.last_failed_at > $6))
            ORDER BY sm.mtime DESC
            LIMIT $2
            FOR UPDATE OF sm SKIP LOCKED`,
          [tenant, CLAIM_BATCH, MAX_SUMMARY_ATTEMPTS, retryFloor, [...held, ...elsewhere], backoffFloor, ...(repair ? [SHORT_TURN_MAX, TRIVIAL_MAX_OUT] : [])])).rows;
        if (rows.length === 0) return { real: [] as string[], seen: 0 };

        let budget = maxReal - realGenerated;
        const trivialIds: string[] = [];
        const realIds: string[] = [];
        for (const r of rows) {
          // MUST mirror the claim query's trivial rule exactly: a re-claimed
          // 'too_short' row that landed in trivialIds would be re-stamped
          // nothing (the UPDATE below is summary=''-guarded) and re-claimed
          // forever.
          const trivial = (Number(r.msg_count) || 0) <= SHORT_TURN_MAX
            && (Number(r.out_tokens) || 0) < TRIVIAL_MAX_OUT;
          if (trivial) trivialIds.push(r.session_id);
          else if (budget > 0) { budget--; realIds.push(r.session_id); }
          else budgetExhausted = true; // over budget → left unleased, re-claimed later
        }
        // Trivial → first_prompt inline (free), done now. left() bounds it; empty
        // first prompt falls back to a marker.
        if (trivialIds.length) {
          await client.query(
            `UPDATE session_metadata
                SET summary = COALESCE(NULLIF(left(first_prompt, 500), ''), '(short session)'),
                    summary_source = 'too_short', indexed_at = $3
              WHERE tenant = $1 AND session_id = ANY($2) AND summary = ''`,
            [tenant, trivialIds, Date.now()]);
          generated += trivialIds.length;
        }
        // Real → take the leases while this tx holds the row locks; the LLM runs
        // OUTSIDE this tx (step 2). A session that another worker took since
        // `held` was read is not in `taken`, and stays with that worker.
        taken = await leases.claim(tenant, realIds, LEASE_MS);
        const mine = new Set(taken);
        for (const id of realIds) if (!mine.has(id)) elsewhere.add(id);
        return { real: taken, seen: rows.length };
      });
    } catch (err) {
      // The transaction rolled back, so nobody works on the sessions it took.
      await leases.release(tenant, taken).catch((e: unknown) => {
        log.warn({ tenant, err: e instanceof Error ? e.message : String(e) }, 'summary worker: the leases of a failed claim stay until they expire');
      });
      if (isPoolEndedError(err)) {
        stopForPoolEnd('claim');
        break;
      }
      throw err;
    }

    if (repair) repairedAt.set(tenant, now);
    totalSeen += claim.seen;
    if (claim.seen === 0) break;            // queue drained for this replica
    if (claim.real.length === 0) continue;  // batch was all trivial / over-budget
    if (opts.signal?.aborted) { stopped = true; break; }

    // (2) Fetch content for the leased real sessions (one read), OUTSIDE any tx.
    const contentById = new Map<string, SessionContent>();
    let cc: any[];
    try {
      cc = (await tenantQuery(pool, tenant,
        `SELECT id, content_json, object_key FROM content_cache WHERE tenant=$1 AND source_type='session' AND id = ANY($2)`,
        [tenant, claim.real])).rows;
    } catch (err) {
      if (isPoolEndedError(err)) {
        stopForPoolEnd('content');
        break;
      }
      throw err;
    }
    // #11: an envelope body may be an object rather than a column; readCachedBody
    // accepts either shape and reads the objects in parallel.
    const bodies = await Promise.all(cc.map((row: any) => readCachedBody(row).catch(() => null)));
    cc.forEach((row: any, i: number) => {
      if (!bodies[i]) return;
      try {
        const built = envelopeToSessionContent(row.id, JSON.parse(bodies[i]!) as CachedEnvelope);
        if (built) contentById.set(row.id, built);
      } catch { /* leave unset → no-content fail */ }
    });

    // (3) LLM with a FIXED concurrency semaphore (lane pool), each result
    // persisted in its own short tx. The LLM never runs inside a transaction.
    let cursor = 0;
    const lane = async (): Promise<void> => {
      for (let i = cursor++; i < claim.real.length; i = cursor++) {
        if (stopped || opts.signal?.aborted) { stopped = true; break; }
        const id = claim.real[i];
        const content = contentById.get(id);
        if (!content) {
          try {
            await persist({ id, ok: false, err: 'no synced content' });
          } catch (err) {
            if (isPoolEndedError(err)) { stopForPoolEnd('persist'); break; }
            throw err;
          }
          continue;
        }
        try {
          const summary = await summarizeBounded(content);
          if (stopped || opts.signal?.aborted) { stopped = true; break; }
          if (!summary || summary.trim().length === 0) throw new Error('summarizer returned empty summary');
          await persist({ id, ok: true, summary, source: summarySource });
          realGenerated++;
        } catch (e) {
          if (isPoolEndedError(e)) { stopForPoolEnd('persist'); break; }
          if (stopped || opts.signal?.aborted) { stopped = true; break; }
          try {
            await persist({ id, ok: false, err: e instanceof Error ? e.message : String(e) });
          } catch (persistErr) {
            if (isPoolEndedError(persistErr)) { stopForPoolEnd('persist'); break; }
            throw persistErr;
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, claim.real.length) }, () => lane()));
    if (stopped || opts.signal?.aborted) { stopped = true; break; }
  }

  return { generated, failed, skipped, ...(stopped || opts.signal?.aborted ? { stopped: true } : {}) };
}

/**
 * Legacy store-scan path for the sqlite backend (local single-user mode + unit
 * tests): no SKIP-LOCKED, no concurrent replicas. Gathers up to `limit`
 * unsummarised sessions from a bounded scan and generates them. Kept verbatim
 * from the original implementation so behaviour on sqlite is unchanged.
 */
async function summarizeViaScan(
  opts: GenerateMissingOptions,
  summarize: (content: SessionContent) => Promise<string>,
  summarySource: SummarySource,
  summarizeBounded: (content: SessionContent) => Promise<string>,
  limit: number,
  concurrency: number,
  now: number,
): Promise<GenerateMissingResult> {
  void summarize; // resolved by the caller; summarizeBounded wraps it
  if (opts.signal?.aborted) return { generated: 0, failed: 0, skipped: 0, stopped: true };
  const store = await createStore({ tenant: opts.tenant });
  const cache = await createMetadataCache({ tenant: opts.tenant });
  let generated = 0;
  let failed = 0;
  let skipped = 0;
  let stopped = false;
  const stopForPoolEnd = (where: string): void => {
    if (!stopped) {
      stopped = true;
      log.info({ tenant: opts.tenant, where }, 'summary worker: database pool ended, stopping pass');
    }
  };
  try {
    const SCAN_CAP = 5000;
    let items;
    try {
      items = await store.listItems('session' as SourceType, SCAN_CAP, 0);
    } catch (err) {
      if (isPoolEndedError(err)) {
        stopForPoolEnd('scan-list');
        return { generated, failed, skipped, stopped: true };
      }
      throw err;
    }
    const candidates: Array<{ id: string; mtime?: number; firstPrompt?: string; content: SessionContent }> = [];
    for (const item of items) {
      if (stopped || opts.signal?.aborted) { stopped = true; break; }
      if (candidates.length >= limit) break;
      try {
        const cached = await cache.get(item.id);
        if (cached?.summary && cached.summary.trim().length > 0) { skipped++; continue; }
        const err = await cache.getSummaryError(item.id);
        if (err && err.attemptCount >= MAX_SUMMARY_ATTEMPTS && now - err.lastFailedAt < RETRY_WINDOW_MS) { skipped++; continue; }
        const raw = await store.getCachedContent(item.id, 'session', 0);
        if (!raw) { skipped++; continue; }
        let envelope: CachedEnvelope;
        try { envelope = JSON.parse(raw) as CachedEnvelope; } catch { skipped++; continue; }
        const content = envelopeToSessionContent(item.id, envelope);
        if (!content) { skipped++; continue; }
        candidates.push({ id: item.id, mtime: item.mtime, firstPrompt: cached?.firstPrompt, content });
      } catch (err) {
        if (isPoolEndedError(err)) { stopForPoolEnd('scan'); break; }
        throw err;
      }
    }
    if (stopped || opts.signal?.aborted) {
      return { generated, failed, skipped, stopped: true };
    }
    let cursor = 0;
    const lane = async (): Promise<void> => {
      for (let i = cursor++; i < candidates.length; i = cursor++) {
        if (stopped || opts.signal?.aborted) { stopped = true; break; }
        const c = candidates[i];
        try {
          const summary = await summarizeBounded(c.content);
          if (stopped || opts.signal?.aborted) { stopped = true; break; }
          if (!summary || summary.trim().length === 0) throw new Error('summarizer returned empty summary');
          await cache.set({
            sessionId: c.id,
            firstPrompt: c.firstPrompt || c.content.firstPrompt.slice(0, 200),
            summary,
            summarySource,
            mtime: c.mtime || now,
            indexedAt: now,
          });
          await cache.clearSummaryError(c.id);
          generated++;
        } catch (e) {
          if (isPoolEndedError(e)) { stopForPoolEnd('scan-persist'); break; }
          if (stopped || opts.signal?.aborted) { stopped = true; break; }
          const msg = e instanceof Error ? e.message : String(e);
          try { await cache.recordSummaryError(c.id, msg); } catch (recErr) {
            if (isPoolEndedError(recErr)) { stopForPoolEnd('scan-record-error'); break; }
          }
          log.warn({ tenant: opts.tenant, sessionId: c.id, err: msg.slice(0, 300) }, 'summary generation failed');
          failed++;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, () => lane()));
  } finally {
    await store.close();
    await cache.close();
  }
  return { generated, failed, skipped, ...(stopped || opts.signal?.aborted ? { stopped: true } : {}) };
}

/**
 * Tenant-aware sweep. Sessions are RLS-partitioned per tenant, so a single
 * unscoped pass only ever sees the default tenant — which on a hosted install
 * holds zero sessions, leaving every real session unsummarised (0 generated, 0
 * failed → silent). Enumerate tenants from the control plane (exactly like the
 * vector backfill worker) and run `generateMissingSummaries` for each. `limit`
 * applies per tenant so one tick stays bounded.
 */
export async function generateMissingSummariesAllTenants(
  opts: GenerateMissingOptions = {},
): Promise<GenerateMissingResult & { tenants: number }> {
  if (opts.signal?.aborted) {
    return { generated: 0, failed: 0, skipped: 0, tenants: 0, stopped: true };
  }
  // No provider configured and no injected summarizer ⇒ nothing to do; skip the
  // control-plane round-trip entirely (mirrors generateMissingSummaries).
  if (!opts.summarize && !serverSummaryConfig()) {
    return { generated: 0, failed: 0, skipped: 0, tenants: 0 };
  }

  const cp = await createControlPlane();
  let tenants: string[] = [];
  try { tenants = await cp.listTenants(); } catch (err) {
    if (isPoolEndedError(err)) {
      log.info('summary worker: database pool ended while listing tenants, stopping sweep');
      return { generated: 0, failed: 0, skipped: 0, tenants: 0, stopped: true };
    }
    /* fall through to default */
  }
  if (opts.signal?.aborted) {
    return { generated: 0, failed: 0, skipped: 0, tenants: 0, stopped: true };
  }
  if (tenants.length === 0) tenants = [process.env.CHAT_RECALL_TENANT || 'default'];

  // Exclude synthetic/healthcheck tenants (e.g. the sync healthcheck 'synccheck')
  // from summary generation — their sessions are probes, not real content, and
  // summarizing them just burns LLM budget on junk. Configurable via
  // SUMMARY_EXCLUDE_TENANTS (comma-separated); defaults to the sync healthcheck.
  const excludedTenants = new Set(
    (process.env.SUMMARY_EXCLUDE_TENANTS ?? 'synccheck')
      .split(',').map((s) => s.trim()).filter(Boolean),
  );
  tenants = tenants.filter((t) => !excludedTenants.has(t));

  // Per-tenant rate caps on REAL (LLM) summaries — server-side abuse protection,
  // never shipped in the published client. Defaults are generous (a hard ceiling,
  // not a normal-use limit); tune down per plan via env / entitlements later.
  // Free first_prompt fallbacks for trivial sessions don't count against these.
  const HOUR_CAP = Math.max(0, Number(process.env.SUMMARY_CAP_PER_HOUR) || 2000);
  const MONTH_CAP = Math.max(0, Number(process.env.SUMMARY_CAP_PER_MONTH) || 50000);
  const { openPgPool, tenantTx } = await import('@chat-recall/engine/core/store/pg-pool.js');
  const pool = await openPgPool(process.env.DATABASE_URL || '');
  const nowMs = Date.now();
  const hourAgo = nowMs - 3_600_000;
  const md = new Date(nowMs);
  const monthStart = Date.UTC(md.getUTCFullYear(), md.getUTCMonth(), 1);

  let generated = 0;
  let failed = 0;
  let skipped = 0;
  let touched = 0;
  let stopped = false;
  for (const tenant of tenants) {
    if (opts.signal?.aborted) { stopped = true; break; }
    try {
      // Compute this tenant's remaining real-summary budget. Real = an LLM-written
      // summary (excludes '' / 'original' / 'too_short'). If the usage probe fails,
      // fall back to uncapped rather than block summarizing.
      let maxReal = Infinity;
      try {
        const u = await tenantTx(pool, tenant, async (c: any) => (await c.query(
          `SELECT count(*) FILTER (WHERE indexed_at >= $2) AS hour,
                  count(*) FILTER (WHERE indexed_at >= $3) AS month
             FROM session_metadata
            WHERE tenant = $1 AND summary <> '' AND summary_source NOT IN ('original','too_short')`,
          [tenant, hourAgo, monthStart])).rows[0]);
        const usedHour = Number(u?.hour || 0);
        const usedMonth = Number(u?.month || 0);
        maxReal = Math.max(0, Math.min(HOUR_CAP - usedHour, MONTH_CAP - usedMonth));
      } catch (err) {
        if (isPoolEndedError(err)) {
          log.info({ tenant }, 'summary worker: database pool ended during usage probe, stopping sweep');
          stopped = true;
          break;
        }
        maxReal = Infinity;
      }

      const r = await generateMissingSummaries({ ...opts, tenant, maxReal });
      generated += r.generated;
      failed += r.failed;
      skipped += r.skipped;
      if (r.generated > 0 || r.failed > 0) touched++;
      if (r.stopped || opts.signal?.aborted) { stopped = true; break; }
    } catch (err) {
      if (isPoolEndedError(err)) {
        log.info({ tenant }, 'summary worker: database pool ended, stopping sweep');
        stopped = true;
        break;
      }
      // One bad tenant must never abort the whole sweep — continue.
      continue;
    }
  }
  return { generated, failed, skipped, tenants: touched, ...(stopped ? { stopped: true } : {}) };
}
