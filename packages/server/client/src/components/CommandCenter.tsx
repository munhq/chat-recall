/**
 * Home: what happened this week, what needs attention, and what this server
 * holds. Each row opens the page that owns the fact.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { Button, Icon, Note, Page, Plate } from './primitives';
import { Bars, Legend, REST } from './charts';
import ConnectMachine from './ConnectMachine';
import HomePatterns from './HomePatterns';
import SyncCoverage from './SyncCoverage';
import { staleSyncAlert } from '../services/sync-label';
import {
  getCodeProjects, getAccountRecommendations, applyAccountRecommendation, getSecretsSummary, getStatus, getSyncStatus, getOutcomeSummary,
  getMe, listDevices, getSyncSources,
  type CodeProjectListed, type CodeRecommendation, type SecretsSummary, type OutcomeDayRow,
} from '../services/api';
import FirstRunChecklist from './FirstRunChecklist';

type Nav = (v: string) => void;

/** What the first-run checklist reads: its four steps, as the server knows them. */
type FirstRunState = { devices: string[]; sessions: number; tools: string[]; firstRecallAt: number | null };

export default function CommandCenter({ setView, onOpenProject, onFocusProjects, onSearch, onOpenSession, cloud }: { setView: Nav; onOpenProject: (id: string) => void; onFocusProjects?: (emphasis: 'critical' | 'hotspots') => void; onSearch?: (q: string) => void; onOpenSession?: (id: string) => void; cloud?: boolean }) {
  const [projects, setProjects] = useState<CodeProjectListed[]>([]);
  const [recs, setRecs] = useState<CodeRecommendation[]>([]);
  const [secrets, setSecrets] = useState<SecretsSummary | null>(null);
  const [status, setStatus] = useState<{ totalSessions?: number } | null>(null);
  const [loading, setLoading] = useState(true);

  // The setup checklist of a new account. It is null while it loads, and null
  // for the demo account. It removes itself when the first search lands.
  const [firstRun, setFirstRun] = useState<FirstRunState | null>(null);
  useEffect(() => {
    let on = true;
    (async () => {
      try {
        const me = await getMe();
        // The demo tenant answers `demo: true` for any address on its domain.
        // Its id is not the literal `demo`, so test the flag, not the id.
        if (!on || me.demo) return;
        const slug = me.teams[0]?.team_slug;
        // Each read fails soft: a checklist with one unknown value still beats
        // no checklist, and the plate disappears on its own rules.
        const [devices, sync, sources] = await Promise.all([
          slug ? listDevices(slug).catch(() => []) : Promise.resolve([]),
          getSyncStatus().catch(() => null),
          getSyncSources().catch(() => null),
        ]);
        if (!on) return;
        const excluded = new Set(sources?.excludeSources ?? []);
        const tools = Array.from(new Set((sources?.sources ?? [])
          .filter((s) => !excluded.has(s.id) && s.sessions > 0)
          .map((s) => s.tool)));
        setFirstRun({
          devices: devices.filter((d) => !d.revoked).map((d) => d.os ? `${d.os}` : d.deviceId),
          sessions: sync?.sessions ?? 0,
          tools,
          firstRecallAt: me.firstRecallAt ?? null,
        });
      } catch { /* no auth, or the server did not answer */ }
    })();
    return () => { on = false; };
  }, []);

  const [syncAlert, setSyncAlert] = useState<null | { kind: 'no-device' | 'stale'; ageH?: number }>(null);
  useEffect(() => {
    if (!cloud) return;
    let on = true;
    (async () => {
      try {
        const me = await getMe();
        const slug = me.teams[0]?.team_slug;
        if (!slug) return;
        const [devices, s] = await Promise.all([listDevices(slug), getSyncStatus()]);
        if (!on) return;
        const active = devices.filter((d) => !d.revoked);
        if (active.length === 0 && s.sessions > 0) setSyncAlert({ kind: 'no-device' });
        else {
          const stale = staleSyncAlert(s, active.length);
          if (stale) setSyncAlert({ kind: 'stale', ageH: stale.ageH });
        }
      } catch { /* the server did not answer */ }
    })();
    return () => { on = false; };
  }, [cloud]);

  // The session count climbs while a computer sends its history. The poll stops
  // showing progress when two readings agree.
  const [syncTick, setSyncTick] = useState<{ sessions: number; arriving: boolean } | null>(null);
  useEffect(() => {
    let on = true;
    let last = -1;
    let stable = 0;
    const poll = async () => {
      try {
        const s = await getSyncStatus();
        if (!on) return;
        const arriving = s.sessions !== last;
        stable = arriving ? 0 : stable + 1;
        last = s.sessions;
        setSyncTick({ sessions: s.sessions, arriving: stable < 2 });
      } catch { /* transient — keep the last reading */ }
    };
    void poll();
    const t = setInterval(poll, 10_000);
    return () => { on = false; clearInterval(t); };
  }, []);

  useEffect(() => {
    let on = true;
    Promise.allSettled([getCodeProjects(), getAccountRecommendations(), getSecretsSummary(), getStatus()])
      .then(([p, r, s, st]) => {
        if (!on) return;
        if (p.status === 'fulfilled') setProjects(p.value);
        if (r.status === 'fulfilled') setRecs(r.value.recommendations);
        if (s.status === 'fulfilled') setSecrets(s.value);
        if (st.status === 'fulfilled') setStatus(st.value as any);
        setLoading(false);
      });
    return () => { on = false; };
  }, []);

  const showHome = useCallback((totalSessions: number) => setStatus({ totalSessions }), []);
  const criticals = projects.reduce((a, p) => a + (p.health?.critical ?? 0), 0);
  const hotspots = projects.reduce((a, p) => a + (p.health?.hotspots ?? 0), 0);
  const leaked = secrets ? (secrets.totals || []).reduce((a, t) => a + (t.findings || 0), 0) : 0;
  const named = (p: CodeProjectListed) => (p.label || p.projectId.replace(/^git:((remote|local):)?/, '')).trim();

  const checklist = firstRun ? (
    <FirstRunChecklist {...firstRun} projects={projects.map(named).filter(Boolean)} onSearch={onSearch} />
  ) : null;

  // Nothing is synced yet, so the only useful thing here is the first computer.
  if (cloud && !loading && (status?.totalSessions ?? 0) === 0) {
    return (
      <Page narrow title="Connect your first computer" lead="Run this command where you use your AI tools. It masks passwords and keys on your computer, then sends your past conversations here.">
        <ConnectMachine onFirstData={showHome} />
      </Page>
    );
  }

  const sessions = syncTick ? syncTick.sessions : status?.totalSessions ?? 0;
  const attention = [
    leaked > 0 && {
      key: 'secrets', name: `${leaked.toLocaleString()} leaked secret${leaked === 1 ? '' : 's'}`,
      note: `In ${(secrets?.sessionsWithFindings ?? 0).toLocaleString()} conversation${secrets?.sessionsWithFindings === 1 ? '' : 's'}. Most frequent: ${(secrets?.topRules || []).slice(0, 2).map((r) => r.rule).join(', ') || 'unknown'}`,
      go: () => setView('security'),
    },
    criticals > 0 && {
      key: 'critical', name: `${criticals.toLocaleString()} critical code finding${criticals === 1 ? '' : 's'}`,
      note: `In ${projects.filter((p) => (p.health?.critical ?? 0) > 0).length} of ${projects.length} projects`,
      go: () => (onFocusProjects ? onFocusProjects('critical') : setView('projects')),
    },
    hotspots > 0 && {
      key: 'hotspots', name: `${hotspots.toLocaleString()} file${hotspots === 1 ? '' : 's'} that change often and are complex`,
      note: 'Most new bugs start in files like these',
      go: () => (onFocusProjects ? onFocusProjects('hotspots') : setView('projects')),
    },
  ].filter(Boolean) as Array<{ key: string; name: string; note: string; go: () => void }>;

  return (
    <Page title="Home">
      {syncAlert && (
        <Note
          className="cr-plate-err"
          title={syncAlert.kind === 'no-device' ? 'No computer can send to this workspace' : `No computer has reported for ${syncAlert.ageH} hours`}
          cmd={syncAlert.kind === 'no-device' ? `chat-recall login ${window.location.origin}` : 'chat-recall service status'}
          footer={syncAlert.kind === 'no-device'
            ? 'Run this on your computer to connect it again.'
            : <>Run this on your computer to see why. Then send the missing conversations with <code>chat-recall sync</code>.</>}
        />
      )}
      {checklist}
      <div className="cr-cols">
        <div>
          <WeekStrip onOpen={() => setView('search')} />
          <ProjectRows projects={projects} loading={loading} nameOf={named} onOpen={onOpenProject} onAll={() => setView('projects')} />
          {onSearch && onOpenSession && <HomePatterns onSearch={onSearch} onOpenSession={onOpenSession} />}
        </div>
        <div>
          <Plate title="Needs attention">
            {loading ? <p className="cr-note-p">Loading…</p> : attention.length === 0 ? (
              <p className="cr-note-p">Nothing. No secret leaked, and no critical finding in your code.</p>
            ) : (
              <div className="cr-rows">
                {attention.map((a) => (
                  <button key={a.key} type="button" className="cr-row" onClick={a.go}>
                    <b>{a.name}</b><em><Icon name="chevronRight" size={18} /></em><small>{a.note}</small>
                  </button>
                ))}
              </div>
            )}
          </Plate>
          <Recommendations recs={recs} />
          <Plate
            title="Stored here"
            tools={<button type="button" className="cr-link" onClick={() => setView('search')}>Open History</button>}
          >
            <SyncCoverage sessions={sessions} arriving={Boolean(syncTick?.arriving)} />
          </Plate>
        </div>
      </div>
    </Page>
  );
}

const PROJECT_ROWS = 6;

function ProjectRows({ projects, loading, nameOf, onOpen, onAll }: {
  projects: CodeProjectListed[]; loading: boolean; nameOf: (p: CodeProjectListed) => string; onOpen: (id: string) => void; onAll: () => void;
}) {
  // The worst score first: that is the project to open.
  const ranked = [...projects].sort((a, b) => (a.health?.score ?? 101) - (b.health?.score ?? 101)).slice(0, PROJECT_ROWS);
  return (
    <Plate title="Code health" tools={projects.length > 0 && <button type="button" className="cr-link" onClick={onAll}>All {projects.length} projects</button>}>
      {ranked.length === 0 ? (
        <p className="cr-note-p">{loading ? 'Loading…' : <>No code is indexed. Run <code>chat-recall code index</code> in a repository.</>}</p>
      ) : (
        <div className="cr-rows">
          {ranked.map((p) => {
            const score = p.health?.score;
            const crit = p.health?.critical ?? 0;
            const tone = score == null ? undefined : score >= 70 ? 'var(--cr-ok-500)' : score >= 40 ? 'var(--cr-warn-500)' : 'var(--cr-err-500)';
            return (
              <button key={p.projectId} type="button" className="cr-row" onClick={() => onOpen(p.projectId)}>
                <b>{nameOf(p)}</b>
                <em style={{ color: tone }}>{score == null ? 'No score' : `${score} of 100`}</em>
                <small>{p.fileCount.toLocaleString()} files</small>
                <small>{crit > 0 ? `${crit} critical` : 'Nothing critical'}</small>
                {score != null && <u><i style={{ width: `${score}%`, background: tone }} /></u>}
              </button>
            );
          })}
        </div>
      )}
    </Plate>
  );
}

function Recommendations({ recs }: { recs: CodeRecommendation[] }) {
  const [all, setAll] = useState(false);
  if (recs.length === 0) return null;
  return (
    <Plate title="Recommended rules">
      <div className="cr-rows">
        {(all ? recs : recs.slice(0, 3)).map((r) => <RecRow key={r.id} rec={r} />)}
      </div>
      {recs.length > 3 && <button type="button" className="cr-more" onClick={() => setAll((v) => !v)}>{all ? 'Show fewer' : `Show all ${recs.length}`}</button>}
    </Plate>
  );
}

function RecRow({ rec }: { rec: CodeRecommendation }) {
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState(false);
  const [busy, setBusy] = useState(false);
  const apply = async () => {
    setBusy(true); setErr(false); setMsg('');
    try {
      const r = await applyAccountRecommendation(rec.id);
      setErr(!r.ok);
      setMsg(r.message || (r.ok ? 'Added. Each computer gets it at its next sync.' : 'The server did not add it.'));
    } catch (e) {
      setErr(true);
      setMsg(e instanceof Error ? `Not added: ${e.message}` : 'Not added. Try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="cr-row" style={{ alignItems: 'center', gap: '4px 14px' }}>
      <b>{rec.title}</b>
      <Button size="sm" onClick={apply} disabled={busy} style={{ gridRow: 'span 2' }}>{busy ? 'Adding…' : rec.action.type === 'append_claude_md' ? 'Apply rule' : 'Apply'}</Button>
      <small>{rec.rationale}</small>
      {msg && <small role="status" style={{ gridColumn: '1 / -1', textAlign: 'left', color: err ? 'var(--cr-err-500)' : 'var(--cr-ok-500)' }}>{msg}</small>}
    </div>
  );
}

// ── The last seven days ─────────────────────────────────────────────────────

type WeekLane = 'shipped' | 'interrupted' | 'in_progress' | 'abandoned' | 'discussion';

/** The order in the column, bottom to top. A colour belongs to an outcome. */
const WEEK_LANES: Array<{ lane: WeekLane; label: string; color: string }> = [
  { lane: 'shipped', label: 'Shipped', color: 'var(--cr-cat-1)' },
  { lane: 'in_progress', label: 'Still open', color: 'var(--cr-cat-2)' },
  { lane: 'interrupted', label: 'Interrupted', color: 'var(--cr-cat-3)' },
  { lane: 'abandoned', label: 'Abandoned', color: 'var(--cr-cat-4)' },
  { lane: 'discussion', label: 'No code changed', color: REST },
];

function toLane(status: OutcomeDayRow['status']): WeekLane {
  if (status === 'shipped' || status === 'interrupted' || status === 'in_progress' || status === 'abandoned') return status;
  return 'discussion';
}

function WeekStrip({ onOpen }: { onOpen: () => void }) {
  const [rows, setRows] = useState<OutcomeDayRow[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let on = true;
    getOutcomeSummary(7)
      .then((r) => { if (on) setRows(r.rows); })
      .catch(() => { if (on) { setRows([]); setFailed(true); } });
    return () => { on = false; };
  }, []);

  const tools = <button type="button" className="cr-link" onClick={onOpen}>Open History</button>;
  const title = 'Last 7 days';
  if (rows === null) return <Plate title={title}><p className="cr-note-p">Loading…</p></Plate>;
  if (failed) return <Plate title={title}><p className="cr-note-p">The server did not answer. Reload the page to try again.</p></Plate>;

  // The server counts in UTC days, so the columns are UTC days too.
  const days = Array.from({ length: 7 }, (_, i) => new Date(Date.now() - (6 - i) * 86_400_000).toISOString().slice(0, 10));
  const byDay = new Map<string, Map<WeekLane, number>>();
  const totals = new Map<WeekLane, number>();
  let added = 0, removed = 0, commits = 0, total = 0;
  for (const r of rows) {
    const lane = toLane(r.status);
    const m = byDay.get(r.day) ?? new Map<WeekLane, number>();
    m.set(lane, (m.get(lane) ?? 0) + r.sessions);
    byDay.set(r.day, m);
    totals.set(lane, (totals.get(lane) ?? 0) + r.sessions);
    added += r.linesAdded; removed += r.linesRemoved; commits += r.commits;
    total += r.sessions;
  }
  if (total === 0) return <Plate title={title} tools={tools}><p className="cr-note-p">No conversation in the last 7 days.</p></Plate>;

  // The columns hold the sessions that changed code. Conversations without code
  // outnumber them by far and would hide them, so they have a row and no column.
  const lanes = WEEK_LANES.filter((l) => l.lane !== 'discussion');
  const code = total - (totals.get('discussion') ?? 0);
  return (
    <Plate title={title} tools={tools} data-testid="week-strip">
      <p className="cr-big">{total.toLocaleString()}</p>
      <p className="cr-big-cap">sessions, {code.toLocaleString()} with code changes</p>
      <Bars
        label="Sessions with code changes for each day"
        height={130}
        columns={days.map((d) => {
          const m = byDay.get(d);
          const sum = lanes.reduce((a, l) => a + (m?.get(l.lane) ?? 0), 0);
          const day = new Date(`${d}T00:00:00Z`);
          const parts = WEEK_LANES.filter((l) => (m?.get(l.lane) ?? 0) > 0).map((l) => `${m!.get(l.lane)} ${l.label.toLowerCase()}`);
          return {
            key: d,
            label: day.toLocaleDateString(undefined, { weekday: 'short', timeZone: 'UTC' }),
            title: `${day.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' })}: ${parts.join(', ') || 'no sessions'}`,
            value: String(sum),
            parts: lanes.map((l) => ({ color: l.color, value: m?.get(l.lane) ?? 0 })),
          };
        })}
      />
      <Legend rows={WEEK_LANES.filter((l) => (totals.get(l.lane) ?? 0) > 0).map((l) => ({
        key: l.lane, color: l.color, name: l.label, value: totals.get(l.lane)!.toLocaleString(),
      }))} />
      <dl className="cr-figs" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
        <div><dt>Commits</dt><dd>{commits.toLocaleString()}</dd></div>
        <div><dt>Lines added</dt><dd>{added.toLocaleString()}</dd></div>
        <div><dt>Lines removed</dt><dd>{removed.toLocaleString()}</dd></div>
      </dl>
    </Plate>
  );
}
