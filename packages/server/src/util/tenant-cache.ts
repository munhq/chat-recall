/**
 * Tenant-scoped in-process TTL cache.
 *
 * Every module-level response cache in a multi-tenant server MUST go through
 * this (or key by `currentTenant()` itself). A plain module-level
 * `let cache = …` predates multi-tenancy and serves the first caller's data
 * to every other tenant for the TTL window — a cross-tenant leak. This class
 * prefixes every key with the request's ambient tenant (AsyncLocalStorage,
 * set by the auth middleware via runWithTenant), so entries can never cross
 * tenants no matter what the caller uses as a key.
 *
 * It ALSO prefixes the ambient VIEWER (per-project team visibility): many cached
 * reads are RLS-filtered per viewer now, so a cache keyed by tenant alone would
 * serve member A's filtered aggregate (project counts, outcome summaries) to
 * member B — leaking exactly what the per-project boundary hides. The viewer
 * segment uses the same '*' (worker/CLI) / '' (null-sub) sentinels as the
 * app.viewer GUC, so a worker-populated entry and a member's entry never collide.
 */
import { currentTenant, currentViewer } from '@chat-recall/engine/core/store/tenant-context.js';

const SEP = '\u0000'; // NUL can't appear in a tenant slug or a sane cache key.

export class TenantTtlCache<T> {
  private entries = new Map<string, { value: T; expiresAt: number }>();
  private loads = new Map<string, Promise<T>>();
  private readonly ttlMs: number;

  constructor(
    ttlMs: number,
    /** Cap across ALL tenants; oldest-inserted entries evict first. */
    private readonly maxEntries = 256,
  ) {
    // One lifetime for every cache of this kind. The check `request-budget` sets
    // it, so the queries of a request do not depend on the time since the last one.
    this.ttlMs = Number(process.env.CHAT_RECALL_TENANT_CACHE_MS) || ttlMs;
  }

  private scopedKey(key: string): string {
    const v = currentViewer();
    const viewer = v === undefined ? '*' : (v ?? '');
    return `${currentTenant() ?? 'default'}${SEP}${viewer}${SEP}${key}`;
  }

  get(key = ''): T | undefined {
    const k = this.scopedKey(key);
    const hit = this.entries.get(k);
    if (!hit) return undefined;
    if (hit.expiresAt <= Date.now()) {
      this.entries.delete(k);
      return undefined;
    }
    return hit.value;
  }

  set(key: string, value: T): void;
  set(value: T): void;
  set(keyOrValue: string | T, maybeValue?: T): void {
    const key = arguments.length === 2 ? (keyOrValue as string) : '';
    const value = arguments.length === 2 ? (maybeValue as T) : (keyOrValue as T);
    const k = this.scopedKey(key);
    this.entries.set(k, { value, expiresAt: Date.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /**
   * The entry of `key`, read with `read` when there is none. Callers that ask
   * during the read wait for the same read, so one request with several lookups
   * in parallel sends one query. A read that fails leaves no entry.
   */
  load(key: string, read: () => Promise<T>): Promise<T> {
    const cached = this.get(key);
    if (cached !== undefined) return Promise.resolve(cached);
    const k = this.scopedKey(key);
    const running = this.loads.get(k);
    if (running) return running;
    const load = Promise.resolve().then(read).then((value) => {
      this.set(key, value);
      return value;
    }).finally(() => {
      if (this.loads.get(k) === load) this.loads.delete(k);
    });
    this.loads.set(k, load);
    return load;
  }

  /** Drop every entry (all tenants). For tests and post-write invalidation. */
  clear(): void {
    this.entries.clear();
    this.loads.clear();
  }
}
