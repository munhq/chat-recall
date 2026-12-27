/**
 * Token-bucket store for rate limiting.
 *
 * A bucket holds up to `capacity` tokens and refills at `refillPerSec`. Each
 * request `consume(cost)`s tokens; if the bucket can't cover the cost the
 * request is denied with a `retryAfterMs` telling the caller when enough will
 * have refilled. This shapes bursty traffic (burst = capacity) around a
 * sustained rate (= refillPerSec) instead of a crude fixed window.
 *
 * Two backends:
 *  - `MemoryStore`  — per-process Map. Exact at one replica; at N replicas the
 *    effective limit is N× (each replica has its own buckets). Fine for the
 *    coarse caps and single-replica deploys.
 *  - `RedisStore`   — shared in Redis (Dragonfly) through one Lua script for
 *    each request. Correct across replicas, so per-tenant fairness holds when
 *    the server scales out. This is the one to use the moment replicaCount > 1.
 *
 * A limiter must never stop the API. When Redis gives no answer, RedisStore
 * uses the buckets of the process for 5 seconds before it asks Redis again.
 */
import { takeTokens, type ScriptRunner } from '../data/shared-counters.js';

export interface ConsumeResult {
  allowed: boolean;
  /** Tokens left after this call (>= 0). */
  remaining: number;
  /** When denied, ms until `cost` tokens will have refilled. 0 when allowed. */
  retryAfterMs: number;
}

export interface RateLimitStore {
  consume(key: string, cost: number, capacity: number, refillPerSec: number): Promise<ConsumeResult>;
}

/** Pure token-bucket math of the in-memory backend. */
function refill(tokens: number, lastMs: number, nowMs: number, capacity: number, refillPerSec: number): number {
  const elapsedSec = Math.max(0, (nowMs - lastMs) / 1000);
  return Math.min(capacity, tokens + elapsedSec * refillPerSec);
}

// ─────────────────────────────────────────────────────────────────────────
// In-memory backend
// ─────────────────────────────────────────────────────────────────────────

export class MemoryStore implements RateLimitStore {
  private buckets = new Map<string, { tokens: number; ts: number }>();
  private lastSweep = 0;

  async consume(key: string, cost: number, capacity: number, refillPerSec: number): Promise<ConsumeResult> {
    const now = Date.now();
    this.sweep(now, refillPerSec, capacity);
    const b = this.buckets.get(key);
    const tokens = b ? refill(b.tokens, b.ts, now, capacity, refillPerSec) : capacity;
    if (tokens >= cost) {
      this.buckets.set(key, { tokens: tokens - cost, ts: now });
      return { allowed: true, remaining: tokens - cost, retryAfterMs: 0 };
    }
    this.buckets.set(key, { tokens, ts: now });
    return { allowed: false, remaining: tokens, retryAfterMs: Math.ceil(((cost - tokens) / refillPerSec) * 1000) };
  }

  /** Drop buckets that have been idle long enough to be full again — bounds
   *  memory without a timer. Runs at most once a minute. */
  private sweep(now: number, refillPerSec: number, capacity: number): void {
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    const fullAfterMs = (capacity / Math.max(refillPerSec, 1e-6)) * 1000;
    for (const [k, v] of this.buckets) {
      if (now - v.ts > fullAfterMs) this.buckets.delete(k);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Redis backend (shared across replicas)
// ─────────────────────────────────────────────────────────────────────────

/** How long the process counts alone after Redis gave no answer. */
export const REDIS_PAUSE_MS = 5000;

export class RedisStore implements RateLimitStore {
  private readonly local = new MemoryStore();
  private pausedUntil = 0;
  constructor(private readonly redis: ScriptRunner) {}

  async consume(key: string, cost: number, capacity: number, refillPerSec: number): Promise<ConsumeResult> {
    if (Date.now() >= this.pausedUntil) {
      try {
        const r = await takeTokens(this.redis, key, capacity, refillPerSec, cost);
        return {
          allowed: r.allowed,
          remaining: r.tokens,
          retryAfterMs: r.allowed ? 0 : Math.ceil(((cost - r.tokens) / refillPerSec) * 1000),
        };
      } catch {
        this.pausedUntil = Date.now() + REDIS_PAUSE_MS;
      }
    }
    return this.local.consume(key, cost, capacity, refillPerSec);
  }
}

/** A store that never blocks — used as the fail-open fallback. */
export class NoopStore implements RateLimitStore {
  async consume(_k: string, _c: number, capacity: number): Promise<ConsumeResult> {
    return { allowed: true, remaining: capacity, retryAfterMs: 0 };
  }
}
