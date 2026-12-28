/**
 * Per-request cost instrumentation (rate-limit policy input).
 *
 * Rate limits can only be set from DATA, not guesses: you need (a) what each
 * request class actually COSTS, and (b) how real tenants actually USE it. This
 * module captures both, with negligible overhead and zero risk to the request
 * path (everything here is best-effort and fails open).
 *
 * Cost: for every request we record wall time, the Postgres time + query count
 * it caused (attributed via a patched pg Client.query + AsyncLocalStorage), the
 * response status, and its rate-limit class + tenant.
 *
 * Two readers, and no row in the database that it measures:
 *   - Prometheus reads histograms per class (metrics/registry.ts). It holds the
 *     history and adds the replicas together.
 *   - GET /metrics/rl-cost reads the newest samples of this process
 *     (queryCostSummary), with the tenants, which are no label of a metric.
 */
import type { Request, Response, NextFunction } from 'express';
import { AsyncLocalStorage } from 'node:async_hooks';
import { openPgPool } from '@chat-recall/engine/core/store/pg-pool.js';
import { onObjectCall } from '@chat-recall/engine/core/store/object-store.js';
import { objectCallSeconds, requestCostDbSeconds, requestCostQueries, requestCostSeconds } from '../metrics/registry.js';

export interface CostCtx {
  dbMs: number; dbQueries: number; objectMs: number; objectCalls: number;
  /** The slowest statement: its time, and the start of its text. The values of a statement are parameters, so the text holds none. */
  slowSqlMs: number; slowSql: string;
}
const SLOW_SQL_CHARS = 80;
const costALS = new AsyncLocalStorage<CostCtx>();

/** The cost of the current request so far, or undefined outside one. */
export function currentCost(): Readonly<CostCtx> | undefined { return costALS.getStore(); }

/** Count each call to object storage into the request that makes it. Calls in parallel add up, so objectMs can be above the wall time. */
export function instrumentObjectCalls(): void {
  onObjectCall(({ method, ms, ok }) => {
    objectCallSeconds.labels(method, String(ok)).observe(ms / 1000);
    const ctx = costALS.getStore();
    if (ctx) { ctx.objectMs += ms; ctx.objectCalls += 1; }
  });
}

// ── pg attribution: count DB time/queries into the active request's context ──
let pgPatched = false;
export async function instrumentPgOnce(): Promise<void> {
  if (pgPatched) return;
  pgPatched = true;
  try {
    const pg = (await import('pg')).default;
    // Patch ONLY Client.prototype.query: Pool.query delegates to a pooled
    // client's query, and tenantQuery uses client.query directly, so this one
    // seam catches every statement without double-counting.
    const Client: any = pg.Client;
    const orig = Client.prototype.query;
    if (orig.__cost_instrumented) return;
    Client.prototype.query = function (this: unknown, ...args: unknown[]) {
      const ctx = costALS.getStore();
      if (!ctx) return orig.apply(this, args);
      const t0 = performance.now();
      const res = orig.apply(this, args);
      if (res && typeof (res as Promise<unknown>).then === 'function') {
        const fin = () => {
          const ms = performance.now() - t0;
          ctx.dbMs += ms;
          ctx.dbQueries += 1;
          if (ms <= ctx.slowSqlMs) return;
          const sql = typeof args[0] === 'string' ? args[0] : String((args[0] as { text?: unknown })?.text ?? '');
          ctx.slowSqlMs = ms;
          ctx.slowSql = sql.slice(0, 4 * SLOW_SQL_CHARS).replace(/\s+/g, ' ').trim().slice(0, SLOW_SQL_CHARS);
        };
        (res as Promise<unknown>).then(fin, fin);
      } else {
        ctx.dbQueries += 1;   // callback/streaming form — count, can't time
      }
      return res;
    };
    Client.prototype.query.__cost_instrumented = true;
  } catch {
    pgPatched = false;   // allow a retry; instrumentation is optional
  }
}

// ── the newest samples of this process ──
export interface CostSample { at: number; tenant: string; rlClass: string; wallMs: number; dbMs: number; dbQueries: number; }
export interface PoolSample { at: number; total: number; idle: number; waiting: number; }

/** Keeps the newest `size` values. A new value takes the place of the oldest one. */
class Ring<T extends { at: number }> {
  private readonly items: T[] = [];
  private next = 0;
  constructor(private readonly size: number) {}
  push(item: T): void {
    if (this.items.length < this.size) this.items.push(item);
    else this.items[this.next] = item;
    this.next = (this.next + 1) % this.size;
  }
  since(at: number): T[] { return this.items.filter((i) => i.at >= at); }
  clear(): void { this.items.length = 0; this.next = 0; }
}

const samples = new Ring<CostSample>(20_000);
const poolSamples = new Ring<PoolSample>(1_000);
const SAMPLE_RATE = (() => { const v = Number(process.env.REQUEST_COST_SAMPLE_RATE); return Number.isFinite(v) && v >= 0 && v <= 1 ? v : 1; })();

export function recordCost(sample: CostSample): void {
  samples.push(sample);
  requestCostSeconds.labels(sample.rlClass).observe(sample.wallMs / 1000);
  requestCostDbSeconds.labels(sample.rlClass).observe(sample.dbMs / 1000);
  requestCostQueries.labels(sample.rlClass).observe(sample.dbQueries);
}
export function recordPool(sample: PoolSample): void { poolSamples.push(sample); lastPool = sample; }

/** TESTS ONLY: drop the samples. */
export function __clearCostSamples(): void { samples.clear(); poolSamples.clear(); }

let started = false;
/** Start the pool sampler. Idempotent. */
export function startCostTelemetry(): void {
  if (started) return;
  started = true;
  void instrumentPgOnce();
  instrumentObjectCalls();
  // Pool saturation: the direct DB-pressure signal. waiting>0 ⇒ at the ceiling.
  setInterval(() => { void samplePool(); }, 10_000).unref();
}

let lastPool = { total: 0, idle: 0, waiting: 0 };
async function samplePool(): Promise<void> {
  try {
    const pool: any = await openPgPool();
    recordPool({ at: Date.now(), total: pool.totalCount ?? 0, idle: pool.idleCount ?? 0, waiting: pool.waitingCount ?? 0 });
  } catch { /* best-effort */ }
}
/** Latest pool gauge for the Prometheus endpoint. */
export function latestPoolStats(): { total: number; idle: number; waiting: number } {
  return { total: lastPool.total, idle: lastPool.idle, waiting: lastPool.waiting };
}

// ── the middleware ──
/** Establish a cost context for the request and record a sample on finish. */
export function costMiddleware(req: Request, res: Response, next: NextFunction): void {
  const ctx: CostCtx = { dbMs: 0, dbQueries: 0, objectMs: 0, objectCalls: 0, slowSqlMs: 0, slowSql: '' };
  const t0 = performance.now();
  costALS.run(ctx, () => {
    res.on('finish', () => {
      try {
        if (SAMPLE_RATE < 1 && Math.random() > SAMPLE_RATE) return;
        recordCost({
          at: Date.now(),
          tenant: ((req as any).tenant as string) || req.ip || 'anon',
          rlClass: ((req as any).rlClass as string) || 'unclassified',
          wallMs: performance.now() - t0,
          dbMs: ctx.dbMs,
          dbQueries: ctx.dbQueries,
        });
      } catch { /* never let telemetry break a response */ }
    });
    next();
  });
}

/** The value at `p` (0 to 1) of sorted numbers, with a linear step between two of them, as percentile_cont of SQL. */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const at = (sorted.length - 1) * p;
  const low = Math.floor(at);
  const high = Math.ceil(at);
  return sorted[low] + (sorted[high] - sorted[low]) * (at - low);
}

const mean = (values: number[]): number => values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);

function groupBy(list: CostSample[], key: (s: CostSample) => string): CostSample[][] {
  const groups = new Map<string, CostSample[]>();
  for (const s of list) {
    const k = key(s);
    const g = groups.get(k);
    if (g) g.push(s); else groups.set(k, [s]);
  }
  return [...groups.values()].sort((a, b) => b.length - a.length);
}

export interface CostSummary {
  /** The time of the oldest sample in the answer, in ms, or null with no sample. */
  since: number | null;
  byClass: Array<{ rl_class: string; n: number; rps: number; p50: number; p95: number; p99: number; avg_db_ms: number; avg_queries: number }>;
  topTenants: Array<{ tenant: string; rl_class: string; n: number; rps: number; p99: number }>;
  pool: { total: number; idle: number; waiting: number; max_waiting_window: number };
}

/**
 * Percentile summary per class and for the 20 busiest tenants, over the samples
 * of THIS process in the window. The process keeps the newest 20,000 samples, so
 * a busy server can hold less than the window: `since` tells the real start, and
 * the rates use it.
 */
export function queryCostSummary(windowMinutes = 60, now = Date.now()): CostSummary {
  const windowMs = Math.max(1, Math.floor(windowMinutes)) * 60_000;
  const from = now - windowMs;
  const list = samples.since(from);
  const since = list.length ? list.reduce((min, s) => Math.min(min, s.at), now) : null;
  const seconds = since === null ? windowMs / 1000 : Math.max(1, (now - since) / 1000);
  const wall = (g: CostSample[]) => g.map((s) => s.wallMs).sort((a, b) => a - b);
  return {
    since,
    byClass: groupBy(list, (s) => s.rlClass).map((g) => {
      const w = wall(g);
      return {
        rl_class: g[0].rlClass, n: g.length, rps: g.length / seconds,
        p50: percentile(w, 0.5), p95: percentile(w, 0.95), p99: percentile(w, 0.99),
        avg_db_ms: mean(g.map((s) => s.dbMs)), avg_queries: mean(g.map((s) => s.dbQueries)),
      };
    }),
    topTenants: groupBy(list, (s) => JSON.stringify([s.tenant, s.rlClass])).slice(0, 20).map((g) => ({
      tenant: g[0].tenant, rl_class: g[0].rlClass, n: g.length, rps: g.length / seconds, p99: percentile(wall(g), 0.99),
    })),
    pool: { ...latestPoolStats(), max_waiting_window: poolSamples.since(from).reduce((m, p) => Math.max(m, p.waiting), 0) },
  };
}
