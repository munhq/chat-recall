/**
 * GET /api/usage — tokens over time, by account, project, model, starter, tool and device.
 *
 *   by      hour | day | week | month (default day)
 *   from,to epoch ms (default: the last 30 days)
 *   tz      IANA time zone for the edges of a day, a week and a month (default UTC)
 *   split   the breakdown whose rows also get their periods (default account)
 *   focus   the start of one period: every part but the periods then covers that period only
 *   account, project, model, origin, tool, device   filters, by the `id` of a breakdown row
 *
 * GET /api/usage/tasks — the sessions of the same range and filters, largest first.
 *
 *   q       words of the title or of the project
 *   limit   1 to 200 (default 20)
 */
import express from 'express';
import { createLogger } from '@chat-recall/engine/core/logger.js';
import { pricingFor } from '@chat-recall/engine/core/model-pricing.js';
import { currentTenant } from '@chat-recall/engine/core/store/tenant-context.js';
import { describeSessions, projectsOfSessions, readBuckets, type DeviceBucket, type SessionInfo } from '../data/token-usage.js';

const log = createLogger('usage');
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MAX_TASKS = 200;
export type UsagePeriod = 'hour' | 'day' | 'week' | 'month';
/** The longest range of each period, in days. It bounds the rows of an answer. */
const MAX_DAYS: Record<UsagePeriod, number> = { hour: 14, day: 400, week: 1100, month: 1100 };

export const DIMENSIONS = ['account', 'project', 'model', 'origin', 'tool', 'device'] as const;
export type Dimension = (typeof DIMENSIONS)[number];
/** A bucket with the project of its session. The project is empty when the server does not have the session. */
export type UsageRow = DeviceBucket & { project: string };
export type UsageFilters = Partial<Record<Dimension, string>>;

export interface UsageTotals {
  replies: number; input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number;
  /** Estimate in USD at the list prices of the models that have one. */
  costUsd: number;
  /** Tokens of models with no known price. `costUsd` does not hold them. */
  unpricedTokens: number;
}
/** Totals with the counts that a sum of buckets cannot give. */
export interface UsageStats extends UsageTotals { sessions: number; activeHours: number }
export interface UsageGroup extends UsageStats {
  id: string; name: string; tool?: string;
  /** Tokens of the same length of time before. Null when that time has no record. */
  before: number | null;
}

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

/** A sum that also counts its sessions and its hours. */
class Tally {
  readonly totals = zero();
  private readonly ids = new Set<string>();
  private readonly hours = new Set<number>();
  constructor(private readonly priceOf: PriceOf) {}
  add(r: DeviceBucket): void {
    add(this.totals, r, this.priceOf);
    if (r.session !== '') this.ids.add(r.session);
    this.hours.add(r.hour);
  }
  stats(): UsageStats { return { ...this.totals, sessions: this.ids.size, activeHours: this.hours.size }; }
}

function add(t: UsageTotals, r: DeviceBucket, priceOf: PriceOf): void {
  t.replies += r.replies; t.input += r.input; t.output += r.output;
  t.cacheRead += r.cacheRead; t.cacheWrite += r.cacheWrite; t.reasoning += r.reasoning;
  const p = priceOf(r.model);
  if (p) t.costUsd += (r.input * p.input + r.output * p.output + r.cacheRead * p.cacheRead + r.cacheWrite * p.cacheCreate) / 1e6;
  else t.unpricedTokens += r.input + r.output + r.cacheRead + r.cacheWrite;
}

/** The id of a row in one dimension. An account id is unique inside its tool. */
export function idOf(r: UsageRow, d: Dimension): string {
  return d === 'account' ? `${r.tool}:${r.accountId}` : r[d];
}

const size = (g: Pick<UsageTotals, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>): number => g.input + g.output + g.cacheRead + g.cacheWrite;
const matches = (r: UsageRow, filters: UsageFilters, skip?: Dimension): boolean =>
  DIMENSIONS.every((d) => d === skip || filters[d] === undefined || idOf(r, d) === filters[d]);

function tally(rows: UsageRow[], keyOf: (r: UsageRow) => string, priceOf: PriceOf): Map<string, { first: UsageRow; tally: Tally }> {
  const by = new Map<string, { first: UsageRow; tally: Tally }>();
  for (const r of rows) {
    const key = keyOf(r);
    let g = by.get(key);
    if (!g) by.set(key, g = { first: r, tally: new Tally(priceOf) });
    g.tally.add(r);
  }
  return by;
}

function groups(rows: UsageRow[], earlier: UsageRow[], d: Dimension, filters: UsageFilters, priceOf: PriceOf): UsageGroup[] {
  const of = (list: UsageRow[]) => tally(list.filter((r) => matches(r, filters, d)), (r) => idOf(r, d), priceOf);
  const before = of(earlier);
  return [...of(rows)].map(([id, { first, tally: t }]) => {
    const old = before.get(id);
    return {
      id, name: first[d], ...(d === 'account' ? { tool: first.tool } : {}), ...t.stats(),
      before: earlier.length === 0 ? null : old ? size(old.tally.totals) : 0,
    };
  }).sort((a, b) => size(b) - size(a));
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
        if (by === 'month') {
          const d = new Date(local);
          local = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
        } else {
          // Day 0 of the epoch is a Thursday.
          local = (by === 'day' ? day : day - (day + 3) % 7) * DAY_MS;
        }
      }
      start = by === 'hour' ? local - o : local - offset(local - o);
      starts.set(hour, start);
    }
    return start;
  };
}

/** The share of one name in a task. */
export interface UsageShare { name: string; tokens: number }
export interface UsageTask extends UsageStats {
  session: string; title: string; project: string;
  /** The server has the session, so a reader can open it. */
  synced: boolean;
  /** The first and the last hour with tokens. */
  first: number; last: number;
  accounts: UsageShare[]; models: UsageShare[]; origins: UsageShare[];
}

/** One task for each session, with its subagents, largest first. */
export function tasksOf(rows: UsageRow[], filters: UsageFilters, known: Map<string, SessionInfo>, q = '', limit = 20): { total: number; tasks: UsageTask[] } {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const wanted = (r: UsageRow): boolean => {
    if (r.session === '' || !matches(r, filters)) return false;
    if (words.length === 0) return true;
    const info = known.get(r.session);
    const text = `${info?.title ?? ''} ${info?.project ?? r.project}`.toLowerCase();
    return words.every((w) => text.includes(w));
  };
  const kept = new Map<string, UsageRow[]>();
  for (const r of rows) {
    if (!wanted(r)) continue;
    const list = kept.get(r.session);
    if (list) list.push(r); else kept.set(r.session, [r]);
  }
  const priceOf = priceReader();
  const largest = [...kept].map(([session, list]) => {
    const t = new Tally(priceOf);
    for (const r of list) t.add(r);
    return { session, list, stats: t.stats() };
  }).sort((a, b) => size(b.stats) - size(a.stats)).slice(0, limit);
  const shares = (list: UsageRow[], nameOf: (r: UsageRow) => string): UsageShare[] => {
    const by = new Map<string, number>();
    for (const r of list) by.set(nameOf(r), (by.get(nameOf(r)) ?? 0) + size(r));
    return [...by].map(([name, tokens]) => ({ name, tokens })).sort((a, b) => b.tokens - a.tokens);
  };
  return {
    total: kept.size,
    tasks: largest.map(({ session, list, stats }) => ({
      session, title: known.get(session)?.title ?? '', project: list[0].project, synced: known.has(session), ...stats,
      first: Math.min(...list.map((r) => r.hour)), last: Math.max(...list.map((r) => r.hour)),
      accounts: shares(list, (r) => r.account), models: shares(list, (r) => r.model), origins: shares(list, (r) => r.origin),
    })),
  };
}

export const withProjects = (rows: DeviceBucket[], projects: Map<string, string>): UsageRow[] =>
  rows.map((r) => ({ ...r, project: projects.get(r.session) ?? '' }));

/** The tokens of each row of one breakdown in each period, by the `id` of the row. */
export function seriesOf(rows: UsageRow[], split: Dimension, filters: UsageFilters, startOf: (hour: number) => number): Record<string, Array<{ at: number; tokens: number }>> {
  const by = new Map<string, Map<number, number>>();
  for (const r of rows) {
    if (!matches(r, filters)) continue;
    const id = idOf(r, split);
    let points = by.get(id);
    if (!points) by.set(id, points = new Map());
    const at = startOf(r.hour);
    points.set(at, (points.get(at) ?? 0) + size(r));
  }
  return Object.fromEntries([...by].map(([id, points]) => [id, [...points].map(([at, tokens]) => ({ at, tokens })).sort((a, b) => a.at - b.at)]));
}

/** Upper edges of the tokens that a model reads for one reply. The last group has no edge. */
const READ_EDGES = [50_000, 150_000, 300_000, null] as const;

/** Tokens and replies by the length of the conversation that each reply reads. */
export function readSizes(rows: UsageRow[]): Array<{ upTo: number | null; replies: number; tokens: number }> {
  const out = READ_EDGES.map((upTo) => ({ upTo: upTo as number | null, replies: 0, tokens: 0 }));
  for (const r of rows) {
    if (r.replies === 0) continue;
    const read = (size(r) - r.output) / r.replies;
    let at = 0;
    while (at < READ_EDGES.length - 1 && read >= READ_EDGES[at]!) at++;
    const group = out[at];
    group.replies += r.replies; group.tokens += size(r);
  }
  return out;
}

/** Tokens of each hour of the week, on the clock of a time zone. Day 0 is Monday. */
export function weekHours(rows: UsageRow[], timeZone: string): Array<{ day: number; hour: number; tokens: number; sessions: number }> {
  const dayStart = periodStarter('day', timeZone);
  const clock = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', hour: 'numeric', weekday: 'short' });
  const dayOf = new Map(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((name, i) => [name, i]));
  const cells = new Map<string, { day: number; hour: number; tokens: number; ids: Set<string> }>();
  const cellOf = new Map<number, { day: number; hour: number }>();
  for (const r of rows) {
    let at = cellOf.get(r.hour);
    if (!at) {
      const parts = clock.formatToParts(r.hour);
      const part = (type: string) => parts.find((p) => p.type === type)!.value;
      cellOf.set(r.hour, at = { day: dayOf.get(part('weekday'))!, hour: Number(part('hour')) });
    }
    const key = `${at.day}:${at.hour}`;
    let c = cells.get(key);
    if (!c) cells.set(key, c = { ...at, tokens: 0, ids: new Set() });
    c.tokens += size(r);
    if (r.session !== '') c.ids.add(`${dayStart(r.hour)}:${r.session}`);
  }
  return [...cells.values()].map(({ ids, ...c }) => ({ ...c, sessions: ids.size })).sort((a, b) => a.day - b.day || a.hour - b.hour);
}

/** The hour with the most sessions at the same time. */
export function busiestHour(rows: UsageRow[]): { at: number; sessions: number } | null {
  const by = new Map<number, Set<string>>();
  for (const r of rows) {
    if (r.session === '') continue;
    let ids = by.get(r.hour);
    if (!ids) by.set(r.hour, ids = new Set());
    ids.add(r.session);
  }
  let best: { at: number; sessions: number } | null = null;
  for (const [at, ids] of by) if (!best || ids.size > best.sessions) best = { at, sessions: ids.size };
  return best;
}

export interface SummaryOptions { split?: Dimension; focus?: number | null; earlier?: UsageRow[]; timeZone?: string }

/** The answer of the route. Each breakdown skips its own filter, so its other rows stay available. */
export function summarise(rows: UsageRow[], filters: UsageFilters, startOf: (hour: number) => number, { split = 'account', focus = null, earlier = [], timeZone = 'UTC' }: SummaryOptions = {}) {
  const priceOf = priceReader();
  const periods = new Map<number, UsageTotals & { at: number }>();
  for (const r of rows) {
    if (!matches(r, filters)) continue;
    const at = startOf(r.hour);
    let p = periods.get(at);
    if (!p) periods.set(at, p = { at, ...zero() });
    add(p, r, priceOf);
  }
  const shown = focus === null ? rows : rows.filter((r) => startOf(r.hour) === focus);
  const kept = shown.filter((r) => matches(r, filters));
  const stats = (list: UsageRow[]) => { const t = new Tally(priceOf); for (const r of list) t.add(r); return t.stats(); };
  return {
    totals: stats(kept),
    before: earlier.length === 0 ? null : stats(earlier.filter((r) => matches(r, filters))),
    periods: [...periods.values()].sort((a, b) => a.at - b.at),
    series: seriesOf(rows, split, filters, startOf),
    breakdown: Object.fromEntries(DIMENSIONS.map((d) => [d, groups(shown, earlier, d, filters, priceOf)])) as Record<Dimension, UsageGroup[]>,
    readSizes: readSizes(kept),
    weekHours: weekHours(kept, timeZone),
    busiestHour: busiestHour(kept),
  };
}

function validTimeZone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); return /^[A-Za-z0-9_+\-/]{1,64}$/.test(tz); } catch { return false; }
}

interface Query { by: UsagePeriod; from: number; to: number; timeZone: string; split: Dimension; focus: number | null; filters: UsageFilters }
const one = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** The parameters that both routes read, or the text of the refusal. */
export function readQuery(query: Record<string, unknown>, now = Date.now()): Query | string {
  const by = (one(query.by) ?? 'day') as UsagePeriod;
  const to = Number(one(query.to) ?? now);
  const from = Number(one(query.from) ?? to - 30 * DAY_MS);
  const timeZone = one(query.tz) ?? 'UTC';
  const split = (one(query.split) ?? 'account') as Dimension;
  const focus = one(query.focus) === undefined ? null : Number(one(query.focus));
  if (!Object.hasOwn(MAX_DAYS, by)) return 'by must be hour, day, week or month';
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from) return 'from and to must be times, and from must be before to';
  if (to - from > MAX_DAYS[by] * DAY_MS) return `a view by ${by} covers at most ${MAX_DAYS[by]} days`;
  if (!validTimeZone(timeZone)) return 'tz is not a known time zone';
  if (!DIMENSIONS.includes(split)) return `split must be one of ${DIMENSIONS.join(', ')}`;
  if (focus !== null && !Number.isSafeInteger(focus)) return 'focus must be the start of a period';
  const filters: UsageFilters = {};
  for (const d of DIMENSIONS) { const v = one(query[d]); if (v !== undefined) filters[d] = v; }
  return { by, from, to, timeZone, split, focus, filters };
}

const taskInfo = (info: SessionInfo | undefined) => ({ title: info?.title ?? '', project: info?.project ?? '', synced: info !== undefined });
const idsOf = (rows: DeviceBucket[]): string[] => [...new Set(rows.map((r) => r.session))].filter((id) => id !== '');

const router = express.Router();

router.get('/', async (req, res) => {
  const q = readQuery(req.query);
  if (typeof q === 'string') return res.status(400).json({ error: q });
  try {
    const tenant = currentTenant() ?? 'default';
    // One read gives the range and the same length of time before it. A focus has no time before it.
    const [all, projects] = await Promise.all([
      readBuckets(tenant, q.focus === null ? Math.max(0, 2 * q.from - q.to) : q.from, q.to), projectsOfSessions(tenant)]);
    const rows = withProjects(all, projects);
    const { by, from, to, timeZone, split, focus, filters } = q;
    return res.json({
      by, from, to, timeZone, split, focus,
      ...summarise(rows.filter((r) => r.hour >= from), filters, periodStarter(by, timeZone), { split, focus, timeZone, earlier: rows.filter((r) => r.hour < from) }),
    });
  } catch (err) {
    log.error({ err }, 'usage read failed');
    return res.status(500).json({ error: 'the token usage could not be read' });
  }
});

router.get('/tasks', async (req, res) => {
  const q = readQuery(req.query);
  if (typeof q === 'string') return res.status(400).json({ error: q });
  const limit = Number(one(req.query.limit) ?? 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TASKS) return res.status(400).json({ error: `limit must be 1 to ${MAX_TASKS}` });
  try {
    const tenant = currentTenant() ?? 'default';
    const startOf = periodStarter(q.by, q.timeZone);
    const all = await readBuckets(tenant, q.from, q.to);
    const rows = withProjects(
      q.focus === null ? all : all.filter((r) => startOf(r.hour) === q.focus),
      q.filters.project === undefined ? new Map() : await projectsOfSessions(tenant));
    const words = (one(req.query.q) ?? '').slice(0, 200).trim();
    // A search reads the title of every session. A list with no search reads the titles that it shows.
    const searched = words === '' ? new Map<string, SessionInfo>() : await describeSessions(tenant, idsOf(rows));
    const { total, tasks } = tasksOf(rows, q.filters, searched, words, limit);
    const known = words === '' ? await describeSessions(tenant, tasks.map((t) => t.session)) : searched;
    return res.json({ total, tasks: tasks.map((t) => ({ ...t, ...taskInfo(known.get(t.session)) })) });
  } catch (err) {
    log.error({ err }, 'usage tasks read failed');
    return res.status(500).json({ error: 'the token usage could not be read' });
  }
});

export default router;
