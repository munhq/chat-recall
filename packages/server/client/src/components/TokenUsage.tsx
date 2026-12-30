/** Tokens by account, session, model, tool and device, for each hour, day or week. */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { getUsage, type UsageDimension, type UsageGroup, type UsageReport, type UsageSession, type UsageTotals } from '../services/api';
import { TOOL_MAP } from '../services/tools';
import { axisTop, fillPeriods, formatTokens, periodLabel, periodStarts, type UsagePeriod } from '../utils/usage-periods';
import { Button, Note, Plate, Schedule, SegmentedControl, ToolBadge } from './primitives';
import './TokenUsage.css';

type Measure = 'all' | 'input' | 'output' | 'cache' | 'cost';
type Filters = Partial<Record<UsageDimension, string>>;

const RANGES: Record<UsagePeriod, Array<{ count: number; label: string }>> = {
  hour: [{ count: 24, label: '24 hours' }, { count: 72, label: '3 days' }, { count: 168, label: '7 days' }],
  day: [{ count: 7, label: '7 days' }, { count: 30, label: '30 days' }, { count: 90, label: '90 days' }],
  week: [{ count: 12, label: '12 weeks' }, { count: 26, label: '26 weeks' }, { count: 52, label: '52 weeks' }],
};
const MEASURES: Array<{ id: Measure; label: string }> = [
  { id: 'all', label: 'All tokens' },
  { id: 'input', label: 'Input' },
  { id: 'output', label: 'Output' },
  { id: 'cache', label: 'Cache' },
  { id: 'cost', label: 'Cost at API prices' },
];
const TABLES: Array<{ id: UsageDimension; title: string; one: string }> = [
  { id: 'account', title: 'Accounts', one: 'Account' },
  { id: 'origin', title: 'Started by', one: 'Started by' },
  { id: 'model', title: 'Models', one: 'Model' },
  { id: 'tool', title: 'Tools', one: 'Tool' },
  { id: 'device', title: 'Devices', one: 'Device' },
];
/** Rows of a table before "Show all". */
const FIRST_ROWS = 10;

function valueOf(t: UsageTotals, m: Measure): number {
  switch (m) {
    case 'input': return t.input;
    case 'output': return t.output;
    case 'cache': return t.cacheRead + t.cacheWrite;
    case 'cost': return t.costUsd;
    default: return t.input + t.output + t.cacheRead + t.cacheWrite;
  }
}

const dollars = (n: number): string => (n > 0 && n < 0.01 ? '<$0.01'
  : `$${n.toLocaleString(undefined, n < 100 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumFractionDigits: 0 })}`);
const show = (n: number, m: Measure): string => (m === 'cost' ? dollars(n) : formatTokens(n));

function costOf(t: UsageTotals): string {
  return t.costUsd === 0 && t.unpricedTokens > 0 ? 'No price' : dollars(t.costUsd);
}

const ORIGINS: Record<string, string> = { person: 'You', subagent: 'Subagents', script: 'Scripts and agents' };

/** The last part of a repository id or of a path. */
function shortProject(project: string): string {
  return project.replace(/\/+$/, '').split(/[/:]/).pop() ?? '';
}

function nameOf(d: UsageDimension, g: UsageGroup): string {
  if (d === 'tool') return (TOOL_MAP as Record<string, { label: string }>)[g.id]?.label ?? g.name;
  if (d === 'origin') return ORIGINS[g.id] ?? 'Not recorded';
  return g.name || { account: 'Account not recorded', model: 'Model not recorded', device: 'Device not recorded' }[d];
}

const VALUE_COLS = [
  { key: 'share', head: 'Share', kind: 'val' as const },
  { key: 'all', head: 'All', kind: 'val' as const },
  { key: 'input', head: 'Input', kind: 'val' as const },
  { key: 'output', head: 'Output', kind: 'val' as const },
  { key: 'cache', head: 'Cache', kind: 'val' as const },
  { key: 'cost', head: 'Cost', kind: 'val' as const },
  { key: 'replies', head: 'Replies', kind: 'val' as const },
  { key: 'context', head: 'Context per reply', kind: 'val' as const },
];
/** The share of a row in the selected measure. A small row reads as "<1%". */
function shareOf(n: number, total: number): string {
  if (!(n > 0) || !(total > 0)) return '0%';
  const pct = (n / total) * 100;
  return pct < 1 ? '<1%' : `${Math.round(pct)}%`;
}

const valueCells = (t: UsageTotals, m: Measure, total: number) => ({
  share: shareOf(valueOf(t, m), total),
  replies: t.replies.toLocaleString(),
  context: formatTokens(t.replies > 0 ? (t.input + t.cacheRead + t.cacheWrite) / t.replies : 0),
  all: formatTokens(valueOf(t, 'all')), input: formatTokens(t.input), output: formatTokens(t.output),
  cache: formatTokens(valueOf(t, 'cache')), cost: costOf(t),
});

const largestFirst = <T extends UsageTotals>(rows: T[], m: Measure): T[] => [...rows].sort((a, b) => valueOf(b, m) - valueOf(a, m));

export default function TokenUsage({ onOpenSession }: { onOpenSession: (sessionId: string) => void }) {
  const [by, setBy] = useState<UsagePeriod>('day');
  const [count, setCount] = useState(30);
  const [measure, setMeasure] = useState<Measure>('all');
  const [filters, setFilters] = useState<Filters>({});
  const [loaded, setLoaded] = useState<{ report: UsageReport; by: UsagePeriod; starts: number[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(true);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    const now = Date.now();
    const starts = periodStarts(by, count, now);
    setBusy(true);
    setFailed(false);
    getUsage({ by, from: starts[0], to: now, filters })
      .then((report) => { if (current) setLoaded({ report, by, starts }); })
      .catch(() => { if (current) setFailed(true); })
      .finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [by, count, filters, attempt]);

  const toggle = (d: UsageDimension, id: string) => setFilters((f) => {
    const next = { ...f };
    if (next[d] === id) delete next[d]; else next[d] = id;
    return next;
  });

  const report = loaded?.report;
  const filtered = Object.keys(filters).length > 0;
  const empty = report && !filtered && report.breakdown.account.length === 0;
  const groupOf = new Map(report ? TABLES.flatMap((t) => report.breakdown[t.id].map((g) => [`${t.id}:${g.id}`, g] as const)) : []);

  return (
    <div className="cr-usage" data-testid="token-usage">
      <h2 className="cr-usage-h">Tokens</h2>
      <div className="cr-usage-controls">
        <SegmentedControl
          value={by}
          onChange={(v) => { setBy(v as UsagePeriod); setCount(RANGES[v as UsagePeriod][v === 'day' ? 1 : 0].count); }}
          options={[{ value: 'hour', label: 'Hour' }, { value: 'day', label: 'Day' }, { value: 'week', label: 'Week' }]}
        />
        <SegmentedControl
          value={String(count)}
          onChange={(v) => setCount(Number(v))}
          options={RANGES[by].map((r) => ({ value: String(r.count), label: r.label }))}
        />
        {TABLES.filter((t) => filters[t.id] !== undefined).map((t) => {
          const g = groupOf.get(`${t.id}:${filters[t.id]}`);
          return (
            <Button key={t.id} size="sm" iconRight="x" onClick={() => toggle(t.id, filters[t.id]!)} aria-label={`Remove the filter ${t.one}`}>
              {t.one}: {g ? nameOf(t.id, g) : filters[t.id]}
            </Button>
          );
        })}
        {filtered && <Button size="sm" variant="ghost" onClick={() => setFilters({})}>Clear filters</Button>}
      </div>

      {failed && (
        <Note title="Token usage did not load">
          <div className="cr-note-p">
            <p style={{ margin: '0 0 10px' }}>The server did not answer this request.</p>
            <Button size="sm" onClick={() => setAttempt((n) => n + 1)}>Try again</Button>
          </div>
        </Note>
      )}
      {!report && !failed && <p role="status" style={{ color: 'var(--cr-fg-2)' }}>Loading token usage…</p>}
      {empty && !failed && (
        <Note title="No tokens in this range" cmd={`curl -fsSL ${window.location.origin}/install.sh | sh`}>
          <div className="cr-note-p">Each computer counts its own tokens and sends them when it syncs. The first count reads every transcript and can take a few minutes. If a computer is missing here, run this command on it to update chat-recall.</div>
        </Note>
      )}

      {report && !empty && !failed && (
        <div aria-busy={busy} style={{ opacity: busy ? 0.6 : 1 }}>
          <Plate flush>
            <div className="cr-usage-sum">
              {MEASURES.map((m) => (
                <button key={m.id} type="button" aria-pressed={measure === m.id} onClick={() => setMeasure(m.id)}>
                  {m.label}<b>{m.id === 'cost' ? costOf(report.totals) : show(valueOf(report.totals, m.id), m.id)}</b>
                </button>
              ))}
            </div>
            <Chart by={loaded!.by} starts={loaded!.starts} report={report} measure={measure} />
            {measure === 'cost' && (
              <div className="cr-plate-cap">
                An estimate from public API prices. A subscription does not bill this amount.
                {report.totals.unpricedTokens > 0 && ` ${formatTokens(report.totals.unpricedTokens)} tokens are from models with no known price.`}
              </div>
            )}
            <details className="cr-usage-more">
              <summary>Show as a table</summary>
              <Schedule
                stack
                cols={[{ key: 'name', head: by === 'hour' ? 'Hour' : by === 'day' ? 'Day' : 'Week', kind: 'pn' }, ...VALUE_COLS]}
                rows={[...report.periods].reverse().map((p) => ({
                  id: String(p.at),
                  cells: { name: periodLabel(loaded!.by, p.at, true), ...valueCells(p, measure, valueOf(report.totals, measure)) },
                }))}
                empty="No tokens in this range"
              />
            </details>
          </Plate>
          <div className="cr-usage-stack">
            {TABLES.slice(0, 2).map((t) => (
              <Breakdown key={t.id} measure={measure} dimension={t.id} title={t.title} one={t.one} groups={report.breakdown[t.id]} selected={filters[t.id]} onToggle={(id) => toggle(t.id, id)} />
            ))}
            <Sessions sessions={report.sessions} measure={measure} total={valueOf(report.totals, measure)} onOpen={onOpenSession} />
            {TABLES.slice(2).map((t) => (
              <Breakdown key={t.id} measure={measure} dimension={t.id} title={t.title} one={t.one} groups={report.breakdown[t.id]} selected={filters[t.id]} onToggle={(id) => toggle(t.id, id)} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function Sessions({ sessions, measure, total, onOpen }: { sessions: UsageSession[]; measure: Measure; total: number; onOpen: (id: string) => void }) {
  const [all, setAll] = useState(false);
  const sorted = largestFirst(sessions, measure);
  return (
    <div>
      <Schedule
        stack
        caption="Largest sessions"
        cols={[{ key: 'name', head: 'Session', kind: 'pn' }, ...VALUE_COLS]}
        rows={(all ? sorted : sorted.slice(0, FIRST_ROWS)).map((s) => ({
          id: JSON.stringify([s.session, s.tool, s.account, s.origin]),
          onSelect: s.synced ? () => onOpen(s.session) : undefined,
          cells: {
            name: (
              <>
                {s.synced ? s.title || 'Session with no title' : 'Session not synced'}
                <span className="pn-sub">
                  {[s.origin === 'subagent' ? 'Subagents of this session' : s.origin === 'script' ? 'Started by a script or an agent' : '', shortProject(s.project), s.account].filter(Boolean).join(' · ')}
                </span>
              </>
            ),
            ...valueCells(s, measure, total),
          },
        }))}
        empty="No session is recorded in this range"
      />
      {sorted.length > FIRST_ROWS && (
        <Button size="sm" variant="ghost" onClick={() => setAll(!all)} style={{ marginTop: 8 }}>
          {all ? 'Show fewer' : `Show all ${sorted.length}`}
        </Button>
      )}
    </div>
  );
}

function Breakdown({ dimension, title, one, groups, measure, selected, onToggle }: {
  dimension: UsageDimension; title: string; one: string; groups: UsageGroup[]; measure: Measure; selected?: string; onToggle: (id: string) => void;
}) {
  const [all, setAll] = useState(false);
  const sorted = largestFirst(groups, measure);
  const total = groups.reduce((n, g) => n + valueOf(g, measure), 0);
  const shown = all ? sorted : sorted.filter((g, i) => i < FIRST_ROWS || g.id === selected);
  return (
    <div>
      <Schedule
        stack
        caption={title}
        cols={[{ key: 'name', head: one, kind: 'pn' }, ...VALUE_COLS]}
        rows={shown.map((g) => ({
          id: g.id,
          current: g.id === selected,
          onSelect: () => onToggle(g.id),
          cells: {
            name: (
              <span className="cr-usage-name">
                {nameOf(dimension, g)}
                {dimension === 'account' && g.tool && <ToolBadge tool={g.tool} size="sm" />}
              </span>
            ),
            ...valueCells(g, measure, total),
          },
        }))}
        empty="No tokens in this range"
      />
      {groups.length > FIRST_ROWS && (
        <Button size="sm" variant="ghost" onClick={() => setAll(!all)} style={{ marginTop: 8 }}>
          {all ? 'Show fewer' : `Show all ${groups.length}`}
        </Button>
      )}
    </div>
  );
}

function Chart({ by, starts, report, measure }: { by: UsagePeriod; starts: number[]; report: UsageReport; measure: Measure }) {
  const [active, setActive] = useState<number | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const columns = useMemo(
    () => fillPeriods(starts, report.periods).map((p) => ({ at: p.at, n: p.value ? valueOf(p.value, measure) : 0 })),
    [starts, report, measure],
  );
  const top = axisTop(Math.max(0, ...columns.map((c) => c.n)));

  // The newest period is at the right end, so a chart wider than the screen opens there.
  useEffect(() => {
    setActive(null);
    if (scroll.current) scroll.current.scrollLeft = scroll.current.scrollWidth;
  }, [starts]);

  const peak = columns.reduce((best, c) => (c.n > best.n ? c : best), columns[0]);
  const read = active !== null ? columns[active] : null;
  const label = MEASURES.find((m) => m.id === measure)!.label;

  const onKeyDown = (e: React.KeyboardEvent) => {
    const from = active ?? columns.length - 1;
    const to = { ArrowLeft: active === null ? from : from - 1, ArrowRight: from + 1, Home: 0, End: columns.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const next = Math.min(columns.length - 1, Math.max(0, to));
    setActive(next);
    scroll.current?.querySelectorAll('.cr-usage-col')[next]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };

  return (
    <>
      <div className="cr-usage-read" aria-live="polite">
        {read
          ? <>{periodLabel(by, read.at, true)}: <b>{show(read.n, measure)}</b></>
          : peak.n > 0 && <>Highest: <b>{show(peak.n, measure)}</b>, {periodLabel(by, peak.at, true)}</>}
      </div>
      <div className="cr-usage-plot">
        <div className="cr-usage-y" aria-hidden="true">
          <span>{show(top, measure)}</span><span>{show(top / 2, measure)}</span><span>0</span>
        </div>
        <div className="cr-usage-scroll" ref={scroll}>
          <div style={{ minWidth: columns.length * 5 }}>
            <div
              className="cr-usage-cols"
              role="group"
              tabIndex={0}
              aria-label={`${label} by ${by}. Use the left and right arrow keys to read each ${by}.`}
              onKeyDown={onKeyDown}
              onPointerLeave={() => setActive(null)}
              onBlur={() => setActive(null)}
            >
              {columns.map((c, i) => (
                <div key={c.at} className="cr-usage-col" data-on={active === i ? '' : undefined} onPointerEnter={() => setActive(i)} onPointerDown={() => setActive(i)}>
                  <i style={{ height: c.n > 0 ? `max(1px, ${(c.n / top) * 100}%)` : 0 }} />
                </div>
              ))}
            </div>
            <div className="cr-usage-x" aria-hidden="true">
              <span>{periodLabel(by, starts[0])}</span>
              <span>{periodLabel(by, starts[Math.floor(starts.length / 2)])}</span>
              <span>{periodLabel(by, starts[starts.length - 1])}</span>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
