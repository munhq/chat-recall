/**
 * GET /api/usage — tokens by account, tool, model, device and origin, for each hour,
 * day or week, and the sessions with the most tokens.
 *
 *   by      hour | day | week (default day)
 *   from,to epoch ms (default: the last 30 days)
 *   tz      IANA time zone for the edges of a day and a week (default UTC)
 *   account, tool, model, device, origin   filters, by the `id` of a breakdown row
 */
import express from 'express';
import { createLogger } from '@chat-recall/engine/core/logger.js';
import { pricingFor } from '@chat-recall/engine/core/model-pricing.js';
import { currentTenant } from '@chat-recall/engine/core/store/tenant-context.js';
import { describeSessions, readBuckets, type DeviceBucket, type SessionInfo } from '../data/token-usage.js';

const log = createLogger('usage');
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const SESSIONS = 10;
export type UsagePeriod = 'hour' | 'day' | 'week';
/** The longest range of each period, in days. It bounds the rows of an answer. */
const MAX_DAYS: Record<UsagePeriod, number> = { hour: 14, day: 400, week: 1100 };

export const DIMENSIONS = ['account', 'tool', 'model', 'device', 'origin'] as const;
export type Dimension = (typeof DIMENSIONS)[number];
export type UsageFilters = Partial<Record<Dimension, string>>;

export interface UsageTotals {
  replies: number; input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number;
  /** Estimate in USD at the list prices of the models that have one. */
  costUsd: number;
  /** Tokens of models with no known price. `costUsd` does not hold them. */
  unpricedTokens: number;
}
export interface UsageGroup extends UsageTotals { id: string; name: string; tool?: string }

const zero = (): UsageTotals => ({ replies: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, unpricedTokens: 0 });

type PriceOf = typeof pricingFor;
/** The price of each model, read from the table once for each answer. */
function priceReader(): PriceOf {
  const known = new Map<string, ReturnType<PriceOf>>();
  return (model) => {
    let p = known.get(model);
    if (p === undefined) known.set(model, p = pricingFor(model));
    return p;
  };
}

function add(t: UsageTotals, r: DeviceBucket, priceOf: PriceOf): void {
  t.replies += r.replies; t.input += r.input; t.output += r.output;
  t.cacheRead += r.cacheRead; t.cacheWrite += r.cacheWrite; t.reasoning += r.reasoning;
  const p = priceOf(r.model);
  if (p) t.costUsd += (r.input * p.input + r.output * p.output + r.cacheRead * p.cacheRead + r.cacheWrite * p.cacheCreate) / 1e6;
  else t.unpricedTokens += r.input + r.output + r.cacheRead + r.cacheWrite;
}

/** The id of a row in one dimension. An account id is unique inside its tool. */
export function idOf(r: DeviceBucket, d: Dimension): string {
  return d === 'account' ? `${r.tool}:${r.accountId}` : r[d];
}

const size = (g: UsageTotals): number => g.input + g.output + g.cacheRead + g.cacheWrite;
const matches = (r: DeviceBucket, filters: UsageFilters, skip?: Dimension): boolean =>
  DIMENSIONS.every((d) => d === skip || filters[d] === undefined || idOf(r, d) === filters[d]);

function groups(rows: DeviceBucket[], d: Dimension, filters: UsageFilters, priceOf: PriceOf): UsageGroup[] {
  const by = new Map<string, UsageGroup>();
  for (const r of rows) {
    if (!matches(r, filters, d)) continue;
    const id = idOf(r, d);
    let g = by.get(id);
    if (!g) by.set(id, g = { id, name: r[d], ...(d === 'account' ? { tool: r.tool } : {}), ...zero() });
    add(g, r, priceOf);
  }
  return [...by.values()].sort((a, b) => size(b) - size(a));
}

export interface UsageSession extends UsageTotals {
  session: string; title: string; project: string; synced: boolean; tool: string; account: string; origin: string;
}

/** Gives the start of the period that holds an hour, in a time zone. A week starts on Monday. */
export function periodStarter(by: UsagePeriod, timeZone: string): (hour: number) => number {
  const wall = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
  /** The time that a clock on the wall shows, minus UTC. */
  const readOffset = (at: number): number => {
    const p: Record<string, number> = {};
    for (const { type, value } of wall.formatToParts(at)) p[type] = Number(value);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - at;
  };
  // The offset changes on a few days of a year, so the two ends of a UTC day give it for the other days.
  const known = new Map<number, number>();
  const edge = (at: number): number => {
    let o = known.get(at);
    if (o === undefined) known.set(at, o = readOffset(at));
    return o;
  };
  const offset = (at: number): number => {
    const day = Math.floor(at / DAY_MS) * DAY_MS;
    const o = edge(day);
    return o === edge(day + DAY_MS) ? o : readOffset(at);
  };
  const starts = new Map<number, number>();
  return (hour) => {
    let start = starts.get(hour);
    if (start === undefined) {
      const o = offset(hour);
      let local = hour + o;
      if (by === 'hour') local = Math.floor(local / HOUR_MS) * HOUR_MS;
      else {
        const day = Math.floor(local / DAY_MS);
        // Day 0 of the epoch is a Thursday.
        local = (by === 'day' ? day : day - (day + 3) % 7) * DAY_MS;
      }
      start = by === 'hour' ? local - o : local - offset(local - o);
      starts.set(hour, start);
    }
    return start;
  };
}

/** The sessions with the most tokens. The subagents of a session have a row of their own. */
export function largestSessions(rows: DeviceBucket[], filters: UsageFilters, limit = SESSIONS): UsageSession[] {
  const priceOf = priceReader();
  const by = new Map<string, UsageSession>();
  for (const r of rows) {
    if (r.session === '' || !matches(r, filters)) continue;
    const key = JSON.stringify([r.session, r.tool, r.accountId, r.origin]);
    let s = by.get(key);
    if (!s) by.set(key, s = { session: r.session, title: '', project: '', synced: false, tool: r.tool, account: r.account, origin: r.origin, ...zero() });
    add(s, r, priceOf);
  }
  return [...by.values()].sort((a, b) => size(b) - size(a)).slice(0, limit);
}

/** Adds the titles. The server has no row for a session that is not synced. */
export const withTitles = (sessions: UsageSession[], known: Map<string, SessionInfo>): UsageSession[] =>
  sessions.map((s) => { const info = known.get(s.session); return info ? { ...s, ...info, synced: true } : s; });

/** The answer of the route. Each breakdown skips its own filter, so its other rows stay available. */
export function summarise(rows: DeviceBucket[], filters: UsageFilters, startOf: (hour: number) => number) {
  const kept = rows.filter((r) => matches(r, filters));
  const priceOf = priceReader();
  const totals = zero();
  const periods = new Map<number, UsageTotals & { at: number }>();
  for (const r of kept) {
    add(totals, r, priceOf);
    const at = startOf(r.hour);
    let p = periods.get(at);
    if (!p) periods.set(at, p = { at, ...zero() });
    add(p, r, priceOf);
  }
  return {
    totals,
    periods: [...periods.values()].sort((a, b) => a.at - b.at),
    breakdown: Object.fromEntries(DIMENSIONS.map((d) => [d, groups(rows, d, filters, priceOf)])) as Record<Dimension, UsageGroup[]>,
  };
}

function validTimeZone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); return /^[A-Za-z0-9_+\-/]{1,64}$/.test(tz); } catch { return false; }
}

const router = express.Router();

router.get('/', async (req, res) => {
  const one = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  const by = (one(req.query.by) ?? 'day') as UsagePeriod;
  const to = Number(one(req.query.to) ?? Date.now());
  const from = Number(one(req.query.from) ?? to - 30 * DAY_MS);
  const timeZone = one(req.query.tz) ?? 'UTC';
  if (!Object.hasOwn(MAX_DAYS, by)) return res.status(400).json({ error: 'by must be hour, day or week' });
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from) return res.status(400).json({ error: 'from and to must be times, and from must be before to' });
  if (to - from > MAX_DAYS[by] * DAY_MS) return res.status(400).json({ error: `a view by ${by} covers at most ${MAX_DAYS[by]} days` });
  if (!validTimeZone(timeZone)) return res.status(400).json({ error: 'tz is not a known time zone' });
  const filters: UsageFilters = {};
  for (const d of DIMENSIONS) { const v = one(req.query[d]); if (v !== undefined) filters[d] = v; }
  try {
    const tenant = currentTenant() ?? 'default';
    const rows = await readBuckets(tenant, from, to);
    const largest = largestSessions(rows, filters);
    const known = await describeSessions(tenant, [...new Set(largest.map((s) => s.session))]);
    return res.json({ by, from, to, timeZone, ...summarise(rows, filters, periodStarter(by, timeZone)), sessions: withTitles(largest, known) });
  } catch (err) {
    log.error({ err }, 'usage read failed');
    return res.status(500).json({ error: 'the token usage could not be read' });
  }
});

export default router;
