/**
 * The rate limit of the sign-in routes, counted in Redis for all replicas.
 *
 * When Redis gives no answer, the process counts by itself until Redis answers
 * again. A sign-in route thus always has a limit.
 */
import { countInWindow, type ScriptRunner } from './shared-counters.js';
import { createLogger } from '@chat-recall/engine/core/logger.js';

const log = createLogger('auth-rate-limit');
const MAX_LOCAL_KEYS = 10_000;

export interface Rule { window: number; max: number }
export interface Verdict { allowed: boolean; retryAfter: number | null }

/** The same window as the script of countInWindow, in one process. */
export class LocalWindows {
  private readonly keys = new Map<string, { n: number; last: number; end: number }>();

  consume(key: string, rule: Rule, now = Date.now()): Verdict {
    const windowMs = rule.window * 1000;
    if (this.keys.size >= MAX_LOCAL_KEYS) {
      for (const [k, v] of this.keys) if (v.end <= now) this.keys.delete(k);
      // The oldest key goes when each key is live, so the map keeps its size.
      if (this.keys.size >= MAX_LOCAL_KEYS) this.keys.delete(this.keys.keys().next().value as string);
    }
    const hit = this.keys.get(key);
    const n = hit && now - hit.last < windowMs ? hit.n : 0;
    if (n >= rule.max) return { allowed: false, retryAfter: Math.ceil((hit!.last + windowMs - now) / 1000) };
    this.keys.set(key, { n: n + 1, last: now, end: now + windowMs });
    return { allowed: true, retryAfter: null };
  }
}

/** The storage that better-auth calls once for each request (`rateLimit.customStorage`). */
export interface RateLimitStorage { consume(key: string, rule: Rule): Promise<Verdict> }

export function authRateLimitStorage(redis: ScriptRunner): RateLimitStorage {
  const local = new LocalWindows();
  let warned = false;
  return {
    async consume(key, rule) {
      try {
        const r = await countInWindow(redis, key, rule.window * 1000, rule.max);
        warned = false;
        return { allowed: r.allowed, retryAfter: r.allowed ? null : Math.ceil(r.retryAfterMs / 1000) };
      } catch (err) {
        if (!warned) log.warn({ err: err instanceof Error ? err.message : String(err) }, 'Redis gives no answer: this process counts the sign-in requests');
        warned = true;
        return local.consume(key, rule);
      }
    },
  };
}
