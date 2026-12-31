/** What used the tokens: over time, by account, project, model, starter, tool and device, and task by task. */
import React, { useEffect, useRef, useState } from 'react';
import {
  getUsage, getUsageTasks,
  type UsageDimension, type UsageFilters, type UsageGroup, type UsageQuery, type UsageReport, type UsageShare, type UsageStats, type UsageTask, type UsageTotals,
} from '../services/api';
import { TOOL_MAP } from '../services/tools';
import { fillPeriods, formatTokens, periodLabel, periodStarts, type UsagePeriod } from '../utils/usage-periods';
import { Bars, CATEGORY, Legend, REST } from './charts';
import { Button, Input, Note, Page, Plate, SegmentedControl, Tabs } from './primitives';
import './TokenUsage.css';

interface Range { id: string; label: string; by: UsagePeriod; count: number }
const RANGES: Range[] = [
  { id: 'day', label: '24 hours', by: 'hour', count: 24 },
  { id: 'week', label: '7 days', by: 'day', count: 7 },
  { id: 'month', label: '30 days', by: 'day', count: 30 },
  { id: 'year', label: '12 months', by: 'month', count: 12 },
];
const DIMENSIONS: Array<{ id: UsageDimension; label: string }> = [
  { id: 'account', label: 'Account' },
  { id: 'project', label: 'Project' },
  { id: 'model', label: 'Model' },
  { id: 'origin', label: 'Started by' },
  { id: 'tool', label: 'Tool' },
  { id: 'device', label: 'Device' },
];
const ORIGINS: Record<string, string> = { person: 'You', subagent: 'Subagents', script: 'Scripts and agents' };
const FIRST_GROUPS = 7;
const FIRST_PROJECTS = 10;
const FIRST_TASKS = 10;
const HOUR_MS = 3_600_000;

const totalOf = (t: UsageTotals): number => t.input + t.output + t.cacheRead + t.cacheWrite;
const readPerReply = (t: UsageTotals): number => (t.replies > 0 ? (totalOf(t) - t.output) / t.replies : 0);
const count = (n: number): string => n.toLocaleString();
const plural = (n: number, one: string, many = `${one}s`): string => `${count(n)} ${n === 1 ? one : many}`;

function dollars(n: number): string {
  if (n > 0 && n < 0.01) return '<$0.01';
  return `$${n.toLocaleString(undefined, n < 100 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumFractionDigits: 0 })}`;
}
/** The price of the tokens. The mark ≥ says that some of them have no known price. */
function costOf(t: UsageTotals): string {
  if (t.costUsd === 0 && t.unpricedTokens > 0) return 'No price';
  return `${t.unpricedTokens > totalOf(t) * 0.005 ? '≥ ' : ''}${dollars(t.costUsd)}`;
}
function shareOf(n: number, total: number): string {
  if (!(n > 0) || !(total > 0)) return '0%';
  const pct = (n / total) * 100;
  return pct < 1 ? '<1%' : `${Math.round(pct)}%`;
}
/** The change from the time before. Empty when that time has no record. */
function change(now: number, before: number | null | undefined): string {
  if (before === null || before === undefined) return '';
  if (before === 0) return now > 0 ? 'new' : '';
  const ratio = now / before;
  if (ratio >= 10) return `×${Math.round(ratio)}`;
  const pct = Math.round((ratio - 1) * 100);
  return pct === 0 ? 'no change' : `${pct > 0 ? '+' : '−'}${Math.abs(pct)}%`;
}

/** The last part of a repository id or of a path. */
const shortProject = (id: string): string => id.replace(/\/+$/, '').split(/[/:]/).pop() || 'No project recorded';
const toolLabel = (id: string): string => (TOOL_MAP as Record<string, { label: string } | undefined>)[id]?.label ?? id;
const originLabel = (id: string): string => ORIGINS[id] ?? 'Not recorded';
const titleOf = (t: UsageTask): string => (t.synced ? t.title || 'Session with no title' : 'Session not synced');

function nameOf(d: UsageDimension, g: { id: string; name: string }): string {
  switch (d) {
    case 'tool': return toolLabel(g.id);
    case 'origin': return originLabel(g.id);
    case 'project': return shortProject(g.id);
    default: return g.name || `${{ account: 'Account', model: 'Model', device: 'Device' }[d]} not recorded`;
  }
}

interface Loaded { report: UsageReport; range: Range; starts: number[]; split: UsageDimension; query: UsageQuery }

export default function TokenUsage({ onOpenSession }: { onOpenSession: (sessionId: string) => void }) {
  const [range, setRange] = useState(RANGES[1]);
  const [split, setSplit] = useState<UsageDimension>('account');
  const [filters, setFilters] = useState<UsageFilters>({});
  const [focus, setFocus] = useState<number | null>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(true);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    const now = Date.now();
    const starts = periodStarts(range.by, range.count, now);
    const query: UsageQuery = { by: range.by, from: starts[0], to: now, focus, filters };
    setBusy(true);
    setFailed(false);
    getUsage({ ...query, split })
      .then((report) => { if (current) setLoaded({ report, range, starts, split, query }); })
      .catch(() => { if (current) setFailed(true); })
      .finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [range, split, filters, focus, attempt]);

  const toggle = (d: UsageDimension, id: string) => setFilters((f) => {
    const next = { ...f };
    if (next[d] === id) delete next[d]; else next[d] = id;
    return next;
  });

  const report = loaded?.report;
  const groups = new Map(DIMENSIONS.flatMap((d) => (report?.breakdown[d.id] ?? []).map((g) => [`${d.id}:${g.id}`, g] as const)));
  const chosen = DIMENSIONS.filter((d) => filters[d.id] !== undefined).map((d) => {
    const g = groups.get(`${d.id}:${filters[d.id]}`);
    return { ...d, name: g ? nameOf(d.id, g) : filters[d.id]! };
  });
  const filtered = chosen.length > 0 || focus !== null;
  const none = report !== undefined && report.totals.replies === 0;

  return (
    <Page
      title="Tokens"
      data-testid="token-usage"
      tools={(
        <SegmentedControl
          label="Period"
          value={range.id}
          onChange={(id) => { setRange(RANGES.find((r) => r.id === id)!); setFocus(null); }}
          options={RANGES.map((r) => ({ value: r.id, label: r.label }))}
        />
      )}
    >
      {filtered && (
        <div className="cr-usage-chosen">
          {chosen.map((c) => (
            <Button key={c.id} variant="primary" iconRight="x" onClick={() => toggle(c.id, filters[c.id]!)} aria-label={`Remove the filter ${c.label}: ${c.name}`}>{c.name}</Button>
          ))}
          {focus !== null && (
            <Button variant="primary" iconRight="x" onClick={() => setFocus(null)} aria-label={`Remove the filter ${periodLabel(range.by, focus, true)}`}>{periodLabel(range.by, focus, true)}</Button>
          )}
          {chosen.length + (focus === null ? 0 : 1) > 1 && <Button variant="ghost" onClick={() => { setFilters({}); setFocus(null); }}>Remove all</Button>}
        </div>
      )}

      {failed && (
        <Note title="The token use did not load">
          <div className="cr-note-p">
            <p>The server did not answer.</p>
            <Button onClick={() => setAttempt((n) => n + 1)}>Try again</Button>
          </div>
        </Note>
      )}
      {!report && !failed && <p role="status" className="cr-usage-quiet">Loading token use…</p>}
      {none && !failed && (filtered ? (
        <Plate title="No tokens here"><p>Remove a filter or choose a longer period.</p></Plate>
      ) : (
        <Note title={`No tokens in the last ${loaded!.range.label}`} cmd={`curl -fsSL ${window.location.origin}/install.sh | sh`}>
          <div className="cr-note-p">Each computer counts its own tokens and sends them when it syncs. The first count reads every conversation and can take a few minutes. If a computer is missing, run this command on it to update Chat Recall.</div>
        </Note>
      ))}

      {report && !none && !failed && (
        <>
          <div className="cr-cols cr-usage" aria-busy={busy}>
            <div>
              <OverTime loaded={loaded!} filters={filters} onSplit={setSplit} onFocus={setFocus} onToggle={toggle} />
              <Kinds totals={report.totals} />
              {loaded!.range.id !== 'day' && <WeekHours cells={report.weekHours} />}
            </div>
            <div>
              <Numbers report={report} />
              <UsedFor key={JSON.stringify([loaded!.range.id, loaded!.query.focus, loaded!.query.filters])} loaded={loaded!} onOpen={onOpenSession} />
              <ReadSizes sizes={report.readSizes} />
            </div>
          </div>
          <p className="cr-usage-quiet">
            “At API prices” is what the same tokens cost through the API. A subscription does not bill this amount.
            {report.totals.unpricedTokens > 0 && ` ${formatTokens(report.totals.unpricedTokens)} tokens are from models with no known price.`}
          </p>
        </>
      )}
    </Page>
  );
}

/** Keeps the colour of each row while the reader taps days and filters. */
function useColours(key: string, groups: UsageGroup[]): (id: string) => string {
  const kept = useRef<{ key: string; slots: Map<string, number> }>({ key: '', slots: new Map() });
  if (kept.current.key !== key) kept.current = { key, slots: new Map() };
  const { slots } = kept.current;
  for (const g of groups) if (!slots.has(g.id) && slots.size < CATEGORY.length) slots.set(g.id, slots.size);
  return (id) => { const n = slots.get(id); return n === undefined ? REST : CATEGORY[n]; };
}

function OverTime({ loaded, filters, onSplit, onFocus, onToggle }: {
  loaded: Loaded; filters: UsageFilters;
  onSplit: (d: UsageDimension) => void; onFocus: (at: number | null) => void; onToggle: (d: UsageDimension, id: string) => void;
}) {
  const { report, range, starts, split, query } = loaded;
  const [all, setAll] = useState(false);
  const groups = report.breakdown[split];
  const colour = useColours(`${split}:${range.id}`, groups);
  const total = totalOf(report.totals);
  const sum = groups.reduce((n, g) => n + totalOf(g), 0);
  const few = starts.length <= 7;

  const byColour = new Map<string, number[]>();
  for (const [id, points] of Object.entries(report.series)) {
    const c = colour(id);
    let row = byColour.get(c);
    if (!row) byColour.set(c, row = starts.map(() => 0));
    const sums = row;
    fillPeriods(starts, points).forEach((p, i) => { sums[i] += p.value?.tokens ?? 0; });
  }
  const order = [...CATEGORY, REST].filter((c) => byColour.has(c));
  const every = few || range.id === 'year' ? 1 : Math.ceil(starts.length / 6);

  const label = (at: number): string => {
    const d = new Date(at);
    if (range.id === 'day') return String(d.getHours()).padStart(2, '0');
    if (range.id === 'week') return d.toLocaleDateString(undefined, { weekday: 'short' });
    if (range.id === 'year') return d.toLocaleDateString(undefined, { month: 'narrow' });
    return String(d.getDate());
  };
  const difference = change(total, report.before ? totalOf(report.before) : null);
  const shown = groups.filter((g, i) => all || i < FIRST_GROUPS || filters[split] === g.id);

  return (
    <Plate>
      <h2 className="cr-sr-only">Tokens over time</h2>
      <p className="cr-big">{formatTokens(total)}</p>
      <p className="cr-big-cap">
        {query.focus !== null ? `tokens, ${periodLabel(range.by, query.focus, true)}` : `tokens in the last ${range.label}`}
        {difference && difference !== 'new' && `, ${difference} against the ${range.label} before`}
      </p>
      <Bars
        label={`Tokens for each ${range.by}`}
        selected={query.focus === null ? null : String(query.focus)}
        onSelect={(key) => onFocus(query.focus === Number(key) ? null : Number(key))}
        columns={starts.map((at, i) => {
          const parts = order.map((c) => ({ color: c, value: byColour.get(c)![i] }));
          const n = parts.reduce((a, p) => a + p.value, 0);
          return {
            key: String(at), parts, title: `${periodLabel(range.by, at, true)}: ${formatTokens(n)} tokens`,
            label: (starts.length - 1 - i) % every === 0 ? label(at) : '',
            ...(few ? { value: formatTokens(n) } : {}),
          };
        })}
      />
      <div className="cr-usage-tabs">
        <Tabs label="Split by" value={split} onChange={(d) => { onSplit(d as UsageDimension); setAll(false); }} options={DIMENSIONS.map((d) => ({ value: d.id, label: d.label }))} />
      </div>
      <Legend
        rows={shown.map((g) => ({
          key: g.id, color: colour(g.id), name: nameOf(split, g), value: formatTokens(totalOf(g)),
          note: [split === 'account' && g.tool ? toolLabel(g.tool) : '', shareOf(totalOf(g), sum), change(totalOf(g), g.before)].filter(Boolean).join(', '),
          side: costOf(g), pressed: filters[split] === g.id, onSelect: () => onToggle(split, g.id),
        }))}
      />
      {groups.length > FIRST_GROUPS && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${groups.length}`}</button>}
    </Plate>
  );
}

function Numbers({ report }: { report: UsageReport }) {
  const { totals: t, before, busiestHour } = report;
  const { origin, project } = report.breakdown;
  const others = origin.filter((g) => g.id === 'subagent' || g.id === 'script').reduce((n, g) => n + totalOf(g), 0);
  const known = origin.reduce((n, g) => n + totalOf(g), 0);
  const rows: Array<[string, string, string]> = [
    ['At API prices', costOf(t), before && before.costUsd > 0 ? `${dollars(before.costUsd)} before` : ''],
    ['Replies', count(t.replies), change(t.replies, before?.replies)],
    ['Sessions', count(t.sessions), `in ${plural(project.filter((g) => g.id !== '').length, 'project')}`],
    ['Read for each reply', formatTokens(readPerReply(t)), before && before.replies > 0 ? `${formatTokens(readPerReply(before))} before` : ''],
    ['Written by the AIs', formatTokens(t.output), change(t.output, before?.output)],
    ['Not started by you', shareOf(others, known), 'subagents, scripts and agents'],
    ['Active hours', count(t.activeHours), before ? `${count(before.activeHours)} before` : ''],
  ];
  if (busiestHour) rows.push(['Most sessions in one hour', count(busiestHour.sessions), periodLabel('hour', busiestHour.at)]);
  return (
    <Plate title="In numbers">
      <dl className="cr-figs">
        {rows.map(([name, value, note]) => <div key={name}><dt>{name}</dt><dd>{value}{note && <small>{note}</small>}</dd></div>)}
      </dl>
    </Plate>
  );
}

/** The projects with their tasks, or the tasks that match a search. */
function UsedFor({ loaded, onOpen }: { loaded: Loaded; onOpen: (id: string) => void }) {
  const { report, query } = loaded;
  const [text, setText] = useState('');
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<string | null>(query.filters.project ?? null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSearch(text.trim()), 200);
    return () => clearTimeout(t);
  }, [text]);

  const projects = report.breakdown.project.filter((g) => query.filters.project === undefined || g.id === query.filters.project);
  const top = Math.max(1, ...projects.map(totalOf));
  const shown = all ? projects : projects.slice(0, FIRST_PROJECTS);
  return (
    <Plate title="What you used it for">
      <Input type="search" icon="search" inputSize="lg" placeholder="Find a task or a project" aria-label="Find a task or a project" value={text} onChange={(e) => setText(e.target.value)} onClear={() => setText('')} />
      {search ? <Tasks key={search} query={query} search={search} onOpen={onOpen} /> : (
        <>
          <ul className="cr-rows cr-usage-projects">
            {shown.map((g) => {
              const on = open === g.id;
              return (
                <li key={g.id}>
                  <button type="button" className="cr-row" aria-expanded={on} onClick={() => setOpen(on ? null : g.id)}>
                    <b>{nameOf('project', g)}</b><em>{formatTokens(totalOf(g))}</em>
                    <small>{[plural(g.sessions, 'session'), change(totalOf(g), g.before)].filter(Boolean).join(', ')}</small><small>{costOf(g)}</small>
                    <u aria-hidden="true"><i style={{ width: `${(totalOf(g) / top) * 100}%` }} /></u>
                  </button>
                  {on && <div className="cr-usage-sub"><Tasks query={{ ...query, filters: { ...query.filters, project: g.id } }} onOpen={onOpen} /></div>}
                </li>
              );
            })}
          </ul>
          {projects.length > FIRST_PROJECTS && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${projects.length} projects`}</button>}
        </>
      )}
    </Plate>
  );
}

function Tasks({ query, search, onOpen }: { query: UsageQuery; search?: string; onOpen: (id: string) => void }) {
  const [limit, setLimit] = useState(FIRST_TASKS);
  const [found, setFound] = useState<{ total: number; tasks: UsageTask[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify(query);

  useEffect(() => {
    let current = true;
    setFailed(false);
    getUsageTasks({ ...(JSON.parse(key) as UsageQuery), search, limit })
      .then((r) => { if (current) setFound(r); })
      .catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [key, search, limit, attempt]);

  if (failed) return <p className="cr-usage-quiet">The tasks did not load. <button type="button" className="cr-link" onClick={() => setAttempt((n) => n + 1)}>Try again</button></p>;
  if (!found) return <p role="status" className="cr-usage-quiet">Loading tasks…</p>;
  if (found.total === 0) {
    return <p className="cr-usage-quiet">{search ? `Nothing matches “${search}”. Try one word of the title.` : 'These tokens have no session recorded.'}</p>;
  }
  return (
    <>
      <ul className="cr-rows">
        {found.tasks.map((t) => {
          const on = open === t.session;
          return (
            <li key={t.session}>
              <button type="button" className="cr-row" aria-expanded={on} onClick={() => setOpen(on ? null : t.session)}>
                <b>{titleOf(t)}</b><em>{formatTokens(totalOf(t))}</em>
                <small>{search && t.project ? `${shortProject(t.project)}, ` : ''}{plural(t.replies, 'reply', 'replies')}</small><small>{costOf(t)}</small>
              </button>
              {on && <Detail task={t} onOpen={onOpen} />}
            </li>
          );
        })}
      </ul>
      {found.total > found.tasks.length && limit < 200 && (
        <button type="button" className="cr-more" onClick={() => setLimit(Math.min(200, limit + 30))}>Show more of {count(found.total)}</button>
      )}
    </>
  );
}

function when(first: number, last: number): string {
  const day = (at: number) => new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  const time = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const end = last + HOUR_MS;
  return `${day(first)}, ${time(first)} to ${day(first) === day(last) ? '' : `${day(last)}, `}${time(end)}`;
}

const KINDS: Array<{ key: 'cacheRead' | 'cacheWrite' | 'input' | 'output'; name: string; note: string }> = [
  { key: 'cacheRead', name: 'Conversation read again', note: 'read from the cache' },
  { key: 'cacheWrite', name: 'New to the conversation', note: 'written to the cache' },
  { key: 'input', name: 'Sent without the cache', note: 'input' },
  { key: 'output', name: 'Written by the AI', note: 'output' },
];

function Detail({ task: t, onOpen }: { task: UsageTask; onOpen: (id: string) => void }) {
  const total = totalOf(t);
  const mixes: Array<[string, UsageShare[]]> = [
    ['Model', t.models.map((m) => ({ ...m, name: m.name || 'Not recorded' }))],
    ['Started by', t.origins.map((o) => ({ ...o, name: originLabel(o.name) }))],
    ['Account', t.accounts.map((a) => ({ ...a, name: a.name || 'Not recorded' }))],
    ['Type of token', KINDS.map((k) => ({ name: k.name, tokens: t[k.key] })).filter((k) => k.tokens > 0)],
  ];
  return (
    <div className="cr-usage-detail">
      <p>{when(t.first, t.last)}</p>
      <dl>
        <div><dt>Read for each reply</dt><dd>{formatTokens(readPerReply(t))}</dd></div>
        <div><dt>Written for each reply</dt><dd>{formatTokens(t.replies > 0 ? t.output / t.replies : 0)}</dd></div>
        <div><dt>Active hours</dt><dd>{count(t.activeHours)}</dd></div>
      </dl>
      <div className="cr-usage-mix">
        {mixes.map(([name, shares]) => (
          <div key={name}>
            <h3>{name}</h3>
            <ul>{shares.slice(0, 5).map((s) => <li key={s.name}><span>{s.name}</span><b>{formatTokens(s.tokens)}</b><em>{shareOf(s.tokens, total)}</em></li>)}</ul>
          </div>
        ))}
      </div>
      {t.synced
        ? <Button variant="primary" onClick={() => onOpen(t.session)}>Open the conversation</Button>
        : <p>The conversation is not synced, so only its tokens are here.</p>}
    </div>
  );
}

function Kinds({ totals }: { totals: UsageStats }) {
  const total = totalOf(totals);
  return (
    <Plate title="Type of token">
      <div className="cr-usage-kinds" aria-hidden="true">
        {KINDS.map((k, i) => totals[k.key] > 0 && <i key={k.key} style={{ flex: `${totals[k.key]} 0 0`, background: CATEGORY[i] }} />)}
      </div>
      <Legend rows={KINDS.map((k, i) => ({ key: k.key, color: CATEGORY[i], name: k.name, value: formatTokens(totals[k.key]), note: k.note, side: shareOf(totals[k.key], total) }))} />
    </Plate>
  );
}

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

function WeekHours({ cells }: { cells: UsageReport['weekHours'] }) {
  const [picked, setPicked] = useState<string | null>(null);
  if (cells.length === 0) return null;
  const at = new Map(cells.map((c) => [`${c.day}:${c.hour}`, c]));
  const most = cells.reduce((a, b) => (b.tokens > a.tokens ? b : a));
  const read = (picked !== null && at.get(picked)) || most;
  const time = (h: number) => `${String(h).padStart(2, '0')}:00`;
  return (
    <Plate title="Hours">
      <div className="cr-usage-heat" role="group" aria-label="Tokens by weekday and hour">
        {WEEKDAYS.map((name, day) => (
          <React.Fragment key={name}>
            <span>{name.slice(0, 3)}</span>
            {Array.from({ length: 24 }, (_, hour) => {
              const c = at.get(`${day}:${hour}`);
              return c ? (
                <button
                  key={hour} type="button" aria-pressed={c === read} onClick={() => setPicked(`${day}:${hour}`)}
                  aria-label={`${name} ${time(hour)}, ${formatTokens(c.tokens)} tokens`}
                  style={{ '--o': `${Math.round((0.14 + 0.86 * Math.sqrt(c.tokens / most.tokens)) * 100)}%` } as React.CSSProperties}
                />
              ) : <i key={hour} />;
            })}
          </React.Fragment>
        ))}
        <span />
        {Array.from({ length: 24 }, (_, h) => <small key={h} aria-hidden="true">{h % 6 === 0 ? String(h).padStart(2, '0') : ''}</small>)}
      </div>
      <p className="cr-usage-read" aria-live="polite">
        <b>{read === most ? 'Most tokens: ' : ''}{WEEKDAYS[read.day]} {time(read.hour)}, {formatTokens(read.tokens)}</b> in {plural(read.sessions, 'session')}
      </p>
    </Plate>
  );
}

function ReadSizes({ sizes }: { sizes: UsageReport['readSizes'] }) {
  const replies = sizes.reduce((n, s) => n + s.replies, 0);
  const tokens = sizes.reduce((n, s) => n + s.tokens, 0);
  const share = (n: number, all: number) => (all > 0 ? n / all : 0);
  const top = Math.max(0.01, ...sizes.flatMap((s) => [share(s.replies, replies), share(s.tokens, tokens)]));
  const name = (i: number): string => {
    const { upTo } = sizes[i];
    if (i === 0) return `Under ${formatTokens(upTo!)}`;
    const from = formatTokens(sizes[i - 1].upTo!);
    return upTo === null ? `Over ${from}` : `${from} to ${formatTokens(upTo)}`;
  };
  return (
    <Plate title="Length of the conversation">
      <table className="cr-usage-sizes">
        <thead><tr><th scope="col">Read for each reply</th><th scope="col">Replies</th><th scope="col">Tokens</th></tr></thead>
        <tbody>
          {sizes.map((s, i) => (
            <tr key={s.upTo ?? 'over'}>
              <th scope="row">{name(i)}</th>
              {[[s.replies, replies], [s.tokens, tokens]].map(([n, all], j) => (
                <td key={j}><i style={{ width: `${(share(n, all) / top) * 100}%` }} /><span>{shareOf(n, all)}</span></td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </Plate>
  );
}
