/**
 * Server-side vector backfill — the permanent mechanism that embeds chunks
 * which exist in FTS (`memory_chunks`) but have no row in `memory_vectors`.
 *
 * This backlog appears whenever embeddings weren't being produced for a while
 * (embedder off, model just switched on, a missed batch). New ingests embed on
 * the fly; THIS worker catches up everything else — across ALL tenants — so
 * semantic search becomes complete on its own. No one-off scripts.
 *
 * Gated by EMBEDDING_PROVIDER (mirrors the summary worker's SUMMARY_PROVIDER
 * gate): unset/`none` ⇒ no-op. Each tenant is drained in `batch`-sized embeds
 * up to `perTenantCap` per sweep so one tick stays bounded; the next tick
 * continues where it left off.
 */

import { createControlPlane, createVectorStore, getEmbedder } from '../imports.js';
import type { EmbedderProvider } from '../imports.js';
import { createLogger } from '@chat-recall/engine/core/logger.js';
import { tenantLimits } from '../util/billing.js';

const log = createLogger('vector-backfill-worker');

// pg.Pool throws this immediately on every query once pool.end() has started.
// Stop the sweep immediately on the first one instead of logging per tenant.
const POOL_ENDED_RE = /cannot use a pool after calling end/i;
function isPoolEndedError(err: unknown): boolean {
  return err instanceof Error && POOL_ENDED_RE.test(err.message);
}

/** True when an embedder is configured (so vectors can actually be produced). */
export function serverEmbedderConfigured(): boolean {
  const p = (process.env.EMBEDDING_PROVIDER || '').trim();
  return p.length > 0 && p !== 'none';
}

export interface BackfillResult {
  embedded: number;
  tenants: number;
  /** Over-length chunks split into embed-sized windows this sweep. */
  rewindowed: number;
}

export interface BackfillOptions {
  /** Chunks embedded per round-trip (the embedder batches internally too). */
  batch?: number;
  /** Max chunks embedded per tenant per sweep — bounds one tick's work. */
  perTenantCap?: number;
  /** Cooperative cancellation signal (e.g. during graceful shutdown). */
  signal?: AbortSignal;
}

export async function embedMissingVectors(opts: BackfillOptions = {}): Promise<BackfillResult> {
  if (!serverEmbedderConfigured() || opts.signal?.aborted) return { embedded: 0, tenants: 0, rewindowed: 0 };

  const batch = Math.max(1, opts.batch ?? 256);
  const perTenantCap = Math.max(batch, opts.perTenantCap ?? 5000);
  const embedder = getEmbedder(process.env.EMBEDDING_PROVIDER as EmbedderProvider);

  // Enumerate tenants from the control-plane registry (RLS hides other tenants
  // from a scoped query, so we can't just SELECT DISTINCT under one context).
  const cp = await createControlPlane();
  let tenants: string[] = [];
  try {
    tenants = await cp.listTenants();
  } catch (err) {
    if (isPoolEndedError(err)) {
      log.info('vector backfill: database pool ended while listing tenants, stopping sweep');
      return { embedded: 0, tenants: 0, rewindowed: 0 };
    }
    /* fall through to default */
  }
  if (opts.signal?.aborted) return { embedded: 0, tenants: 0, rewindowed: 0 };
  if (tenants.length === 0) tenants = [process.env.CHAT_RECALL_TENANT || 'default'];

  let embedded = 0;
  let touched = 0;
  let rewindowed = 0;
  for (const tenant of tenants) {
    if (opts.signal?.aborted) break;
    try {
      // Free tenants' chunks are never embedded — embedding is the other metered
      // upstream cost, and an internal cost control rather than a user-facing
      // feature (see PlanLimits.embeddings). On self-host tenantLimits() is
      // FULL_LIMITS, so this is a no-op there. One debug line per sweep per
      // tenant, never per chunk.
      if (!(await tenantLimits(tenant)).embeddings) {
        log.debug({ tenant }, 'vector backfill: plan has no embeddings — tenant skipped');
        continue;
      }
      if (opts.signal?.aborted) break;
      // createVectorStore is async and init()s the store internally — await it
      // (don't call init() again). embedMissing lives on the pg vector store.
      const vs = await createVectorStore(embedder, { tenant }) as unknown as {
        embedMissing(limit: number): Promise<{ embedded: number; scanned: number }>;
        rewindowOversized(opts?: { limit?: number }): Promise<{ rewindowed: number; windowsAdded: number }>;
      };
      // Self-heal over-length chunks BEFORE embedding, so the windows they
      // produce get embedded in this same sweep. A chunk can arrive over-length
      // even though every source caps its own output — synced from another
      // device (no local transcript to re-window from) or from a not-yet-fixed
      // source. Without this it would only ever embed on its truncated prefix.
      // Bounded per tick (drains over successive sweeps); idempotent once clean.
      let rwGuard = 0;
      while (rwGuard++ < 20) {
        if (opts.signal?.aborted) break;
        const rw = await vs.rewindowOversized({ limit: 50 });
        rewindowed += rw.rewindowed;
        if (rw.rewindowed === 0) break;
      }
      if (opts.signal?.aborted) break;
      let perTenant = 0;
      while (perTenant < perTenantCap) {
        if (opts.signal?.aborted) break;
        const r = await vs.embedMissing(batch);
        embedded += r.embedded;
        perTenant += r.embedded;
        // Break when the tenant is drained (scanned < batch) OR the sweep made
        // no progress (embedded 0 on a full batch = a failing/blocked embed).
        // Without the embedded===0 guard a failing batch spins forever — it
        // can't advance perTenant and scanned never drops below batch — which
        // hammered OVMS in a tight loop the whole time embeddings was down.
        if (r.scanned < batch || r.embedded === 0) break;
      }
      if (perTenant > 0) touched++;
      if (opts.signal?.aborted) break;
    } catch (e) {
      if (isPoolEndedError(e)) {
        log.info({ tenant }, 'vector backfill: database pool ended, stopping sweep');
        break;
      }
      // One bad tenant must never abort the whole sweep — continue, but never
      // silently: a swallowed error here is an invisible stall.
      log.error({ err: e, tenant }, 'vector backfill: tenant errored, skipping');
      continue;
    }
  }
  return { embedded, tenants: touched, rewindowed };
}
