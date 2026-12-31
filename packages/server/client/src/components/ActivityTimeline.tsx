// What changed, and in which conversation: edits over time, then each day with
// its conversations and their files. One project, or all of them.
import React, { useEffect, useMemo, useState } from 'react';
import { getActivitySummary, getEditsTimeline, type ActivitySummaryResponse, type AiTool, type EditRow } from '../services/api';
import { VALID_TOOL_FILTERS } from '../services/tools';
import { useUrlState } from '../services/url-state';
import { shortProject } from '../utils/code-words';
import { Bars } from './charts';
import { Lines, STATUS_WORD } from './ConversationOverview';
import { Button, Plate, SegmentedControl, ToolBadge } from './primitives';
import { plural } from './WorkParts';

const PERIODS = [
  { value: '24h', label: '24 h', hours: 24, words: '24 hours' },
  { value: '7d', label: '7 days', hours: 24 * 7, words: '7 days' },
  { value: '30d', label: '30 days', hours: 24 * 30, words: '30 days' },
  { value: '90d', label: '90 days', hours: 24 * 90, words: '90 days' },
];
const EDITS = 1000;
const FIRST_DAYS = 3;
const FIRST_FILES = 4;
const HOUR = 3_600_000;

interface ActivityProps {
  /** Opens the conversation at its changes. */
  onSessionClick: (sessionId: string) => void;
  toolFilter?: string;
  projectFilter?: string | null;
  onOpenProject?: (id: string) => void;
  onActiveProjects?: (byProject: Record<string, number>) => void;
}

interface Loaded { summary: ActivitySummaryResponse; edits: EditRow[]; more: boolean; period: typeof PERIODS[number] }

export default function ActivityTimeline({ onSessionClick, toolFilter = 'all', projectFilter = null, onOpenProject, onActiveProjects }: ActivityProps) {
  const [periodId, setPeriod] = useUrlState('period', '7d', { valid: (v) => PERIODS.some((p) => p.value === v), clearOnUnmount: true });
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(true);
  const [turn, setTurn] = useState(0);
  const [bucket, setBucket] = useState<number | null>(null);
  const tool = VALID_TOOL_FILTERS.has(toolFilter) && toolFilter !== 'all' ? toolFilter as AiTool : null;

  useEffect(() => {
    let on = true;
    const period = PERIODS.find((p) => p.value === periodId) ?? PERIODS[1];
    const scope = { sinceHours: period.hours, project: projectFilter || undefined, tools: tool ? [tool] : undefined };
    setBusy(true);
    setFailed(false);
    setBucket(null);
    Promise.all([getActivitySummary(scope), getEditsTimeline({ ...scope, limit: EDITS })])
      .then(([summary, timeline]) => {
        if (!on) return;
        setLoaded({ summary, edits: timeline.edits, more: timeline.truncated, period });
        onActiveProjects?.(Object.fromEntries(summary.projects.map((p) => [p.id, p.sessions])));
      })
      .catch(() => { if (on) setFailed(true); })
      .finally(() => { if (on) setBusy(false); });
    return () => { on = false; };
  }, [periodId, tool, projectFilter, turn]); // eslint-disable-line react-hooks/exhaustive-deps -- the callback of the parent is new at each render

  return (
    <>
      <SegmentedControl label="Period" value={periodId} onChange={setPeriod} options={PERIODS} />
      {failed && (
        <Plate title="The activity did not load">
          <Button onClick={() => setTurn((n) => n + 1)}>Try again</Button>
        </Plate>
      )}
      {!loaded && !failed && <p role="status" className="cr-cv-quiet">Loading activity…</p>}
      {loaded && !failed && (loaded.summary.totals.sessions === 0
        ? <Plate title={`No file changed in the last ${loaded.period.words}`}><p className="cr-cv-quiet">Choose a longer period.</p></Plate>
        : (
          <div className="cr-cols cr-act" aria-busy={busy}>
            <div>
              <OverTime loaded={loaded} bucket={bucket} onBucket={setBucket} />
              <Days key={`${periodId}:${bucket}`} loaded={loaded} bucket={bucket} oneProject={!!projectFilter} onOpen={onSessionClick} />
            </div>
            <div>
              {!projectFilter && <Projects summary={loaded.summary} onOpen={onOpenProject} />}
              <Files summary={loaded.summary} oneProject={!!projectFilter} />
            </div>
          </div>
        ))}
    </>
  );
}

const isHourly = (l: Loaded) => l.period.hours <= 48;

function OverTime({ loaded, bucket, onBucket }: { loaded: Loaded; bucket: number | null; onBucket: (at: number | null) => void }) {
  const { totals, pulse } = loaded.summary;
  const hourly = isHourly(loaded);
  // The server cuts the days at midnight UTC.
  const day = (at: number, style: Intl.DateTimeFormatOptions) => new Date(at).toLocaleDateString(undefined, { ...style, timeZone: 'UTC' });
  const name = (at: number) => (hourly
    ? new Date(at).toLocaleString(undefined, { weekday: 'long', hour: '2-digit', minute: '2-digit' })
    : day(at, { weekday: 'long', day: 'numeric', month: 'long' }));
  const every = pulse.length <= 8 ? 1 : Math.ceil(pulse.length / 6);
  const results = [
    totals.shipped > 0 && `${totals.shipped} shipped`, totals.inProgress > 0 && `${totals.inProgress} in progress`,
    totals.interrupted > 0 && `${totals.interrupted} interrupted`, totals.abandoned > 0 && `${totals.abandoned} abandoned`,
  ].filter(Boolean).join(', ');
  return (
    <Plate
      title={bucket === null ? `Edits in the last ${loaded.period.words}` : `Edits, ${name(bucket)}`}
      tools={bucket !== null && <button type="button" className="cr-link" onClick={() => onBucket(null)}>Show the whole period</button>}
    >
      <Bars
        label={hourly ? 'Edits for each hour' : 'Edits for each day'} height={140}
        selected={bucket === null ? null : String(bucket)}
        onSelect={(k) => onBucket(bucket === Number(k) ? null : Number(k))}
        columns={pulse.map((p, i) => ({
          key: String(p.bucket),
          label: (pulse.length - 1 - i) % every !== 0 ? '' : hourly ? String(new Date(p.bucket).getHours()).padStart(2, '0') : pulse.length <= 8 ? day(p.bucket, { weekday: 'short' }) : day(p.bucket, { day: 'numeric', month: 'short' }),
          title: `${name(p.bucket)}: ${plural(p.edits, 'edit')} in ${plural(p.sessions, 'conversation')}`,
          ...(pulse.length <= 8 ? { value: String(p.edits) } : {}),
          parts: [{ color: 'var(--cr-brand-500)', value: p.edits }],
        }))}
      />
      <dl className="cr-figs cr-act-figs">
        <div><dt>Conversations</dt><dd>{totals.sessions.toLocaleString()}{results && <small>{results}</small>}</dd></div>
        <div><dt>Files</dt><dd>{totals.files.toLocaleString()}</dd></div>
        <div><dt>Lines</dt><dd><Lines added={totals.linesAdded} removed={totals.linesRemoved} /></dd></div>
      </dl>
    </Plate>
  );
}

interface Work { id: string; project: string; tool: string; last: number; files: Map<string, number> }

/** Each day, the conversations of that day, and the files that each one edited. */
function byDay(edits: EditRow[]): Array<{ day: string; edits: number; work: Work[] }> {
  const days = new Map<string, { edits: number; work: Map<string, Work> }>();
  for (const e of edits) {
    const key = new Date(e.ts).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
    let d = days.get(key);
    if (!d) days.set(key, d = { edits: 0, work: new Map() });
    d.edits++;
    let w = d.work.get(e.sessionId);
    if (!w) d.work.set(e.sessionId, w = { id: e.sessionId, project: e.repoName || shortProject(e.projectId || e.projectPath), tool: e.tool, last: e.ts, files: new Map() });
    w.last = Math.max(w.last, e.ts);
    w.files.set(e.file, (w.files.get(e.file) ?? 0) + 1);
  }
  return [...days].map(([day, d]) => ({ day, edits: d.edits, work: [...d.work.values()].sort((a, b) => b.last - a.last) }));
}

function Days({ loaded, bucket, oneProject, onOpen }: { loaded: Loaded; bucket: number | null; oneProject: boolean; onOpen: (id: string) => void }) {
  const [all, setAll] = useState(false);
  const known = useMemo(() => new Map(loaded.summary.sessions.map((s) => [s.id, s])), [loaded]);
  const span = isHourly(loaded) ? HOUR : 24 * HOUR;
  const days = useMemo(
    () => byDay([...loaded.edits].sort((a, b) => b.ts - a.ts).filter((e) => bucket === null || (e.ts >= bucket && e.ts < bucket + span))),
    [loaded, bucket, span],
  );
  const statusOf = (outcome?: string) => (STATUS_WORD as Record<string, { label: string; tone: string } | undefined>)[outcome === 'inProgress' ? 'in_progress' : outcome ?? ''];
  if (days.length === 0) return <Plate title="What changed"><p className="cr-cv-quiet">{loaded.more ? 'The edits of this time are older than the list.' : 'No edits.'}</p></Plate>;
  return (
    <Plate title="What changed" caption={loaded.more ? `The list holds the last ${loaded.edits.length.toLocaleString()} edits.` : undefined}>
      {(all ? days : days.slice(0, FIRST_DAYS)).map((d) => (
        <section key={d.day} className="cr-act-day">
          <h3>{d.day} <small>{plural(d.edits, 'edit')}</small></h3>
          <ul className="cr-rows">
            {d.work.map((w) => {
              const s = known.get(w.id);
              const status = s?.outcome === 'unknown' ? undefined : statusOf(s?.outcome);
              const files = [...w.files].sort((a, b) => b[1] - a[1]);
              return (
                <li key={w.id}>
                  <button type="button" className="cr-row cr-work-session" title="Open the changes" onClick={() => onOpen(w.id)}>
                    <b>{s?.title || 'Untitled conversation'}</b>
                    <small>{new Date(w.last).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}</small>
                    <small>
                      <ToolBadge tool={w.tool} size="sm" />
                      {!oneProject && <span>{w.project}</span>}
                      {status && <span data-tone={status.tone}>{status.label}</span>}
                    </small>
                    <span className="cr-act-files">
                      {files.slice(0, FIRST_FILES).map(([f]) => <code key={f} title={f}>{f.split('/').pop()}</code>)}
                      {files.length > FIRST_FILES && <span>and {files.length - FIRST_FILES} more</span>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      {days.length > FIRST_DAYS && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show fewer days' : `Show all ${days.length} days`}</button>}
    </Plate>
  );
}

function Projects({ summary, onOpen }: { summary: ActivitySummaryResponse; onOpen?: (id: string) => void }) {
  const rows = [...summary.projects].sort((a, b) => b.linesAdded + b.linesRemoved - a.linesAdded - a.linesRemoved);
  const max = Math.max(1, ...rows.map((p) => p.linesAdded + p.linesRemoved));
  return (
    <Plate title="Projects">
      <ul className="cr-rows">
        {rows.map((p) => {
          const body = (
            <>
              <b>{p.name}</b><Lines added={p.linesAdded} removed={p.linesRemoved} />
              <small>{plural(p.sessions, 'conversation')}, {plural(p.files, 'file')}</small><small>{p.outcomes.shipped > 0 && `${p.outcomes.shipped} shipped`}</small>
              <u aria-hidden="true"><i style={{ width: `${((p.linesAdded + p.linesRemoved) / max) * 100}%` }} /></u>
            </>
          );
          return <li key={p.id}>{onOpen ? <button type="button" className="cr-row" onClick={() => onOpen(p.id)}>{body}</button> : <div className="cr-row">{body}</div>}</li>;
        })}
      </ul>
    </Plate>
  );
}

function Files({ summary, oneProject }: { summary: ActivitySummaryResponse; oneProject: boolean }) {
  if (summary.hotFiles.length === 0) return null;
  const max = Math.max(1, ...summary.hotFiles.map((f) => f.edits));
  return (
    <Plate title="Files that changed most">
      <ul className="cr-rows">
        {summary.hotFiles.map((f) => {
          const cut = f.file.lastIndexOf('/') + 1;
          return (
            <li key={`${f.project}:${f.file}`} className="cr-row" title={f.file}>
              <b>{f.file.slice(cut)}</b><em>{plural(f.edits, 'edit')}</em>
              <small>{f.file.slice(0, cut)}</small><small>{!oneProject && shortProject(f.project)}</small>
              <u aria-hidden="true"><i style={{ width: `${(f.edits / max) * 100}%` }} /></u>
            </li>
          );
        })}
      </ul>
    </Plate>
  );
}
