// Tasks from findings: the switch, what the last run did, and the rules that say
// which findings become tasks.
import React, { useCallback, useEffect, useState } from 'react';
import {
  getAutoTasksPolicy, runAutoTasksNow, setAutoTasksPolicy, SEVERITY_BY_PRI,
  type AutoTasksPolicy, type AutoTasksStatus,
} from '../services/api';
import { projectAddress, severityOf, shortProject, topicOf } from '../utils/code-words';
import { describeRun } from '../utils/task-words';
import { Button } from './primitives';
import { plural, since } from './WorkParts';
import { pollWhileVisible } from '../utils/poll';

type Pri = AutoTasksPolicy['maxPri'];
const RANGE = ['Critical only', 'High and above', 'Medium and above', 'Low and above'];
const LIMITS = [10, 25, 50, 100, 200];

interface Rules {
  policy: AutoTasksStatus | null;
  error: string;
  note: string;
  busy: boolean;
  save: (patch: Partial<AutoTasksPolicy>) => Promise<void>;
  run: () => Promise<void>;
}

export function useTaskRules(onRan: () => void | Promise<void>): Rules {
  const [policy, setPolicy] = useState<AutoTasksStatus | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try { setPolicy(await getAutoTasksPolicy()); setError(''); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }, []);
  // A run on another machine changes these numbers, so an open page reads them again.
  useEffect(() => {
    void load();
    const again = () => { if (document.visibilityState === 'visible') void load(); };
    const stop = pollWhileVisible(load, 60_000);
    window.addEventListener('visibilitychange', again);
    window.addEventListener('focus', again);
    return () => {
      stop();
      window.removeEventListener('visibilitychange', again);
      window.removeEventListener('focus', again);
    };
  }, [load]);

  const save = async (patch: Partial<AutoTasksPolicy>) => {
    if (!policy) return;
    setBusy(true);
    setNote('');
    try {
      await setAutoTasksPolicy({ enabled: policy.enabled, maxPri: policy.maxPri, ...patch });
      await load();
    } catch { setError('The rule was not saved. Try again.'); }
    finally { setBusy(false); }
  };

  const run = async () => {
    setBusy(true);
    setNote('');
    try {
      const did = describeRun(await runAutoTasksNow());
      setNote(did ? `Done: ${did}.` : 'Done. No new finding fits the rules.');
      await Promise.all([load(), onRan()]);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  return { policy, error, note, busy, save, run };
}

const atLimit = (p: AutoTasksStatus): boolean => (p.ceiling ?? 0) > 0 && (p.openCards ?? 0) >= (p.ceiling ?? 0);

function headline(p: AutoTasksStatus): string {
  if (!p.enabled) return 'Off';
  if (atLimit(p)) return `Paused at your limit of ${p.ceiling} open tasks`;
  return `On for ${['critical findings', 'critical and high findings', 'critical, high and medium findings', 'all findings'][p.maxPri]}`;
}

function detail(p: AutoTasksStatus): string {
  if (!p.enabled) return 'Problems that the code scan finds stay on the project pages.';
  if (atLimit(p)) return 'Finish or close a task, or raise the limit, and it continues.';
  const did = p.lastRun ? describeRun(p.lastRun) : '';
  return [
    p.lastRun ? `Last run ${since(p.lastRun.at)}${did ? `: ${did}` : ', no change'}.` : 'It runs after the next code scan.',
    p.eligible > 0 ? `${plural(p.eligible, 'finding')} can become ${p.eligible === 1 ? 'a task' : 'tasks'}.` : '',
  ].filter(Boolean).join(' ');
}

export default function TaskRules({ rules, open, onOpen }: { rules: Rules; open: boolean; onOpen: (v: boolean) => void }) {
  const { policy: p, error, note, busy, save, run } = rules;
  return (
    <section className="cr-plate cr-auto" aria-busy={!p && !error} data-testid="task-rules">
      <div className="cr-auto-bar">
        <label className="cr-switch">
          <input type="checkbox" role="switch" checked={p?.enabled ?? false} disabled={!p || busy} onChange={() => p && save({ enabled: !p.enabled })} />
          <i aria-hidden="true" />
          <span>Add tasks from code findings</span>
        </label>
        <p>
          <b data-testid="auto-headline">{p ? headline(p) : error ? 'Not available' : 'Reading the rules…'}</b>
          <small data-testid="auto-sub">{note || (p ? detail(p) : error)}</small>
        </p>
        {p && (
          <span className="cr-cv-actions">
            {p.enabled && !atLimit(p) && <Button onClick={run} disabled={busy}>{busy ? 'Working…' : 'Run now'}</Button>}
            <Button variant="ghost" aria-expanded={open} onClick={() => onOpen(!open)}>{open ? 'Close rules' : 'Rules'}</Button>
          </span>
        )}
      </div>
      {p && error && <p role="alert" className="cr-work-error">{error}</p>}
      {p && open && <RuleForm p={p} busy={busy} save={save} />}
    </section>
  );
}

function RuleForm({ p, busy, save }: { p: AutoTasksStatus; busy: boolean; save: Rules['save'] }) {
  /** How many findings a range holds, in every project. */
  const count = (pri: number) => p.byProject.reduce((n, r) => n + SEVERITY_BY_PRI.slice(0, pri + 1).reduce((m, s) => m + (r.counts[s] ?? 0), 0), 0);

  // Two stored categories can read as one topic, so a topic switches all of them.
  const all = p.availableCategories ?? [];
  const topics = new Map<string, string[]>();
  for (const c of all) topics.set(topicOf(c), [...(topics.get(topicOf(c)) ?? []), c]);
  const on = new Set(p.categories ?? all);
  const toggleTopic = (ids: string[]) => {
    const next = new Set(on);
    const had = ids.some((c) => next.has(c));
    for (const c of ids) if (had) next.delete(c); else next.add(c);
    if (all.some((c) => next.has(c))) void save({ categories: all.every((c) => next.has(c)) ? null : [...next] });
  };

  const never = new Set(p.excludedProjects ?? []);
  const projects = [...p.byProject, ...[...never].filter((id) => !p.byProject.some((r) => r.projectId === id)).map((projectId) => ({ projectId, counts: {} as Record<string, number>, eligible: 0 }))];
  const setProject = (id: string, v: string) => {
    const list = new Set(never);
    if (v === 'never') list.add(id); else list.delete(id);
    const own = v === '' ? null : { maxPri: Number(v) as Pri };
    void save({
      excludedProjects: [...list],
      // A null removes the rule of this project. The server keeps the other ones.
      ...(v === 'never' ? {} : { perProject: { [id]: own } as AutoTasksPolicy['perProject'] }),
    });
  };
  const limits = [...new Set([...LIMITS, p.ceiling ?? 50])].sort((a, b) => a - b);

  return (
    <div className="cr-auto-form">
      <fieldset>
        <legend>How serious</legend>
        <div className="cr-cv-moods">
          {RANGE.map((label, i) => (
            <button key={label} type="button" className="cr-pill" aria-pressed={p.maxPri === i} disabled={busy} onClick={() => save({ maxPri: i as Pri })}>
              {label} <b>{count(i).toLocaleString()}</b>
            </button>
          ))}
        </div>
      </fieldset>
      {topics.size > 1 && (
        <fieldset>
          <legend>Which topics</legend>
          <div className="cr-cv-moods">
            {[...topics].map(([label, ids]) => (
              <button key={label} type="button" className="cr-pill" aria-pressed={ids.some((c) => on.has(c))} disabled={busy} onClick={() => toggleTopic(ids)}>{label}</button>
            ))}
          </div>
        </fieldset>
      )}
      <label className="cr-auto-limit">
        <span>Most open tasks at one time</span>
        <select className="cr-select" value={p.ceiling ?? 50} disabled={busy} onChange={(e) => save({ ceiling: Number(e.target.value) })}>
          {limits.map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </label>
      <fieldset>
        <legend>Projects</legend>
        {projects.length === 0 ? <p className="cr-cv-quiet">No project has a code scan with findings yet.</p> : (
          <ul className="cr-rows">
            {projects.map((r) => (
              <li key={r.projectId} className="cr-row cr-auto-project">
                <b title={projectAddress(r.projectId)}>{shortProject(r.projectId)}</b>
                <select
                  className="cr-select" data-testid={`floor-${r.projectId}`} disabled={busy}
                  aria-label={`Findings of ${shortProject(r.projectId)} that become tasks`}
                  value={never.has(r.projectId) ? 'never' : String(p.perProject?.[r.projectId]?.maxPri ?? '')}
                  onChange={(e) => setProject(r.projectId, e.target.value)}
                >
                  <option value="">Same as above</option>
                  {RANGE.map((label, i) => <option key={label} value={i}>{label}</option>)}
                  <option value="never">Never</option>
                </select>
                <small>{SEVERITY_BY_PRI.filter((s) => (r.counts[s] ?? 0) > 0).map((s) => `${r.counts[s].toLocaleString()} ${severityOf(s).label.toLowerCase()}`).join(', ') || 'No open finding'}</small>
              </li>
            ))}
          </ul>
        )}
      </fieldset>
      <p className="cr-cv-quiet">The rules run after each code scan. A task closes itself when the scan no longer finds its problem.</p>
    </div>
  );
}
