// The first page of a project: what to do next, how healthy the code is, and the
// latest conversations and decisions.
import React, { useEffect, useMemo, useState } from 'react';
import type { CodeIntel } from '../hooks/useCodeProject';
import {
  applyCodeRecommendation, dismissCodeRecommendation, getDecisions, patchCodeAction, undismissCodeRecommendation, writeTasksToProject,
  type CodeAction, type CodeRecommendation, type Decision, type DismissedRecommendation, type SessionInfo,
} from '../services/api';
import { healthOf, placeOf, severityOf, topicOf } from '../utils/code-words';
import { Button, Chip, Icon, Input, Note, Plate } from './primitives';
import { AddTask, CopyPrompt, PromptText, SessionRows, plural, sessionRow } from './WorkParts';

const FIRST_STEPS = 6;
const FIRST_LANGS = 6;

interface OverviewProps {
  projectId: string;
  code: CodeIntel | null;
  loading: boolean;
  onReload: () => void;
  sessions: { rows: SessionInfo[]; total: number } | null;
  onOpenSession: (id: string) => void;
  onView: (view: 'code' | 'conversations' | 'knowledge') => void;
}

export default function ProjectOverview({ projectId, code, loading, onReload, sessions, onOpenSession, onView }: OverviewProps) {
  return (
    <div className="cr-cols cr-over">
      <div>
        {code ? <NextSteps code={code} onReload={onReload} /> : loading ? <p role="status" className="cr-cv-quiet">Loading the code scan…</p> : (
          <Note title="The code of this project is not scanned" cmd="npx chat-recall code index">
            <div className="cr-note-p">Run this command in the folder of the project. The scan finds problems, risky files and circular imports.</div>
          </Note>
        )}
        <Plate title="Latest conversations" tools={sessions && sessions.total > 5 && <button type="button" className="cr-link" onClick={() => onView('conversations')}>All {sessions.total.toLocaleString()}</button>}>
          {!sessions ? <p className="cr-cv-quiet">Loading conversations…</p>
            : sessions.rows.length === 0 ? <p className="cr-cv-quiet">No conversations in this project.</p>
              : <SessionRows rows={sessions.rows.slice(0, 5).map(sessionRow)} onOpen={onOpenSession} />}
        </Plate>
      </div>
      <div>
        {code && <Health code={code} onView={onView} />}
        <Settled projectId={projectId} onView={onView} />
        {code && <Languages code={code} />}
      </div>
    </div>
  );
}

// ── What to do next ─────────────────────────────────────────────────────────
type Step = { id: string; rank: number } & ({ rec: CodeRecommendation; action?: undefined } | { action: CodeAction; rec?: undefined });

/** Advice and fixes in one order: the urgent advice first, then the fixes by priority. */
function stepsOf(code: CodeIntel): Step[] {
  const advice = code.recs.map((rec): Step => ({ id: rec.id, rank: { high: 0, medium: 2.5 }[rec.severity] ?? 4, rec }));
  const fixes = code.actions.filter((a) => a.status !== 'done' && a.status !== 'dismissed').map((action): Step => ({ id: action.id, rank: [1, 2, 3][action.pri] ?? 5, action }));
  return [...advice, ...fixes].sort((a, b) => a.rank - b.rank);
}
const PRIORITY = ['critical', 'high', 'medium', 'low'];
const APPLY: Record<string, string> = { append_claude_md: 'Apply rule', set_label: 'Apply', install_skill: 'Install skill' };

function NextSteps({ code, onReload }: { code: CodeIntel; onReload: () => void }) {
  const steps = useMemo(() => stepsOf(code), [code]);
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [showDismissed, setShowDismissed] = useState(false);
  const queued = code.actions.filter((a) => a.queued && a.status !== 'done').length;
  const [written, setWritten] = useState('');
  const write = async () => {
    const r = await writeTasksToProject(code.project.projectId).catch(() => ({ ok: false, message: undefined }));
    setWritten(r.message || (r.ok ? 'CODE_TASKS.md is on its way to the project.' : 'The file was not written.'));
  };
  return (
    <Plate title="What to do next" data-testid="next-steps">
      {steps.length === 0 ? <p className="cr-cv-quiet">Nothing to do. The last scan found no problem that needs you.</p> : (
        <ul className="cr-rows">
          {(all ? steps : steps.slice(0, FIRST_STEPS)).map((s) => {
            const on = open === s.id;
            const severity = severityOf(s.rec ? s.rec.severity : PRIORITY[s.action.pri] ?? 'low');
            return (
              <li key={s.id}>
                <button type="button" className="cr-row cr-find-row" aria-expanded={on} onClick={() => setOpen(on ? null : s.id)}>
                  <b><Icon name={on ? 'chevronDown' : 'chevronRight'} size={16} /> {s.rec ? s.rec.title : s.action.title}</b>
                  <Chip kind={severity.kind} size="sm">{severity.label}</Chip>
                  <small>{s.rec ? 'Advice for your AI' : topicOf(s.action.category)}</small>
                  <small>{s.action?.queued ? 'On the list' : ''}</small>
                </button>
                {on && (s.rec ? <Advice rec={s.rec} projectId={code.project.projectId} onReload={onReload} /> : <Fix action={s.action} projectId={code.project.projectId} onReload={onReload} />)}
              </li>
            );
          })}
        </ul>
      )}
      {steps.length > FIRST_STEPS && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${steps.length}`}</button>}
      {queued > 0 && (
        <div className="cr-over-foot">
          <button type="button" className="cr-link" onClick={write}>Write the {plural(queued, 'step')} on the list to CODE_TASKS.md</button>
          {written && <span role="status">{written}</span>}
        </div>
      )}
      {code.dismissed.length > 0 && (
        <div className="cr-over-foot" data-testid="recs-dismissed-list">
          <button type="button" className="cr-link" aria-expanded={showDismissed} onClick={() => setShowDismissed(!showDismissed)}>{showDismissed ? 'Hide' : 'Show'} {code.dismissed.length} dismissed</button>
          {showDismissed && <ul className="cr-rows">{code.dismissed.map((r) => <Dismissed key={r.id} rec={r} projectId={code.project.projectId} onReload={onReload} />)}</ul>}
        </div>
      )}
    </Plate>
  );
}

/** One request to the server, with its error in words. */
function useRequest() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const run = async (what: () => Promise<{ ok: boolean; message?: string }>, after: () => void) => {
    setBusy(true);
    setMessage(null);
    const r = await what().catch((e: unknown) => ({ ok: false, message: e instanceof Error ? e.message : undefined }));
    setBusy(false);
    setMessage({ ok: r.ok, text: r.message || (r.ok ? 'Done.' : 'The server refused this change.') });
    if (r.ok) after();
  };
  return { busy, run, note: message && <span role="status" className={message.ok ? 'cr-work-ok' : 'cr-work-error'}>{message.text}</span> };
}

function Advice({ rec, projectId, onReload }: { rec: CodeRecommendation; projectId: string; onReload: () => void }) {
  const { busy, run, note } = useRequest();
  const [reason, setReason] = useState<string | null>(null);
  const rule = typeof rec.action.payload?.text === 'string' ? rec.action.payload.text : '';
  const apply = APPLY[rec.action.type];
  const dismiss = () => run(() => dismissCodeRecommendation(projectId, rec.id, (reason ?? '').trim()), onReload);
  return (
    <div className="cr-work-body">
      <p>{rec.rationale}</p>
      {rec.evidence?.length > 0 && <ul className="cr-over-evidence">{rec.evidence.map((e, i) => <li key={i}>{e}</li>)}</ul>}
      {rule && <blockquote>{rule}</blockquote>}
      <div className="cr-cv-actions">
        {apply && <Button variant="primary" disabled={busy} onClick={() => run(() => applyCodeRecommendation(projectId, rec.id), onReload)}>{busy ? 'Applying…' : apply}</Button>}
        {rule && <CopyPrompt text={rule} label="Copy rule" variant="secondary" />}
        <AddTask title={rec.title} description={[rec.rationale, rule].filter(Boolean).join('\n\n')} projectId={projectId} />
        {reason === null && <Button variant="ghost" onClick={() => setReason('')}>Not for this project</Button>}
        {note}
      </div>
      {reason !== null && (
        <form className="cr-find-more" onSubmit={(e) => { e.preventDefault(); if (reason.trim()) void dismiss(); }}>
          <Input autoFocus aria-label="Why does this not apply here?" placeholder="Why does this not apply here?" value={reason} onChange={(e) => setReason(e.target.value)} />
          <Button type="submit" variant="primary" disabled={!reason.trim() || busy}>Dismiss</Button>
          <Button type="button" variant="ghost" onClick={() => setReason(null)}>Cancel</Button>
        </form>
      )}
    </div>
  );
}

function Fix({ action, projectId, onReload }: { action: CodeAction; projectId: string; onReload: () => void }) {
  const { busy, run, note } = useRequest();
  const patch = (body: { status?: string; queued?: boolean }) => run(async () => ({ ok: await patchCodeAction(action.id, body) }), onReload);
  return (
    <div className="cr-work-body">
      <p>{action.fix}</p>
      {action.loc?.length > 0 && <ul className="cr-find-places">{action.loc.slice(0, 8).map((l, i) => <li key={i}><code>{placeOf(l)}</code></li>)}</ul>}
      <div className="cr-cv-actions">
        <CopyPrompt text={action.agentPrompt} />
        <AddTask title={action.title} description={`${action.fix}\n\n${action.agentPrompt}`} projectId={projectId} />
        <Button disabled={busy} onClick={() => patch({ status: 'done', queued: false })}>Mark as done</Button>
        <Button variant="ghost" disabled={busy} onClick={() => patch({ status: action.queued ? 'suggested' : 'queued', queued: !action.queued })}>{action.queued ? 'Take off the list' : 'Put on the list'}</Button>
        {note}
      </div>
      <PromptText text={action.agentPrompt} />
    </div>
  );
}

function Dismissed({ rec, projectId, onReload }: { rec: DismissedRecommendation; projectId: string; onReload: () => void }) {
  const { busy, run, note } = useRequest();
  return (
    <li className="cr-row">
      <b>{rec.title}</b>
      <button type="button" className="cr-link" disabled={busy} onClick={() => run(() => undismissCodeRecommendation(projectId, rec.id), onReload)}>Put it back</button>
      <small>{rec.dismissal.reason || 'No reason recorded'}{note}</small>
      <small>{rec.dismissal.at ? new Date(rec.dismissal.at).toLocaleDateString() : ''}</small>
    </li>
  );
}

// ── Health ──────────────────────────────────────────────────────────────────
function Health({ code, onView }: { code: CodeIntel; onView: OverviewProps['onView'] }) {
  const { project, behavior } = code;
  const h = project.health;
  const health = healthOf(h.score);
  const s = h.stats ?? {};
  const parts = [
    { n: h.critical, id: 'critical' }, { n: h.high, id: 'high' }, { n: h.medium, id: 'medium' }, { n: h.low, id: 'low' },
  ].filter((p) => p.n > 0).map((p) => ({ ...p, ...severityOf(p.id) }));
  const facts: Array<[string, React.ReactNode]> = [
    ['Files', project.fileCount.toLocaleString()],
    ...(h.totalLines ? [['Lines', h.totalLines.toLocaleString()] as [string, React.ReactNode]] : []),
    ['Files written by AI', `${Math.round((h.aiAuthoredPct || 0) * 100)}%`],
    ...(h.totalCommits ? [['Commits with AI', `${(h.aiCommits ?? 0).toLocaleString()} of ${h.totalCommits.toLocaleString()}`] as [string, React.ReactNode]] : []),
    ...(behavior && behavior.totalSessions > 0 ? [['Conversations with no result', `${behavior.failedOrAbandoned} of ${behavior.totalSessions}`] as [string, React.ReactNode]] : []),
    ...([['god_modules', 'Files that do too much'], ['circular_deps', 'Circular imports'], ['clone_groups', 'Blocks of repeated code'], ['dead_symbols', 'Unused functions'], ['literal_secrets', 'Secrets in the code'], ['literal_todos', 'TODO notes']] as const)
      .filter(([k]) => (s[k] ?? 0) > 0).map(([k, label]): [string, React.ReactNode] => [label, s[k].toLocaleString()]),
  ];
  return (
    <Plate title="Code health" tools={<button type="button" className="cr-link" onClick={() => onView('code')}>Open the code</button>}>
      <p className="cr-cv-status" data-tone={health?.kind}>{health?.word}, {h.score} of 100</p>
      {parts.length > 0 && (
        <>
          <div className="cr-cv-kinds cr-over-bar" aria-hidden="true">{parts.map((p) => <i key={p.id} style={{ flex: `${p.n} 0 0`, background: p.color }} />)}</div>
          <p className="cr-over-counts">{parts.map((p) => <span key={p.id}><i style={{ background: p.color }} />{p.label} <b>{p.n}</b></span>)}</p>
        </>
      )}
      <dl className="cr-cv-pairs">{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
    </Plate>
  );
}

const LANG: Record<string, string> = { ts: 'TypeScript', tsx: 'TypeScript (React)', js: 'JavaScript', jsx: 'JavaScript (React)', py: 'Python', go: 'Go', rs: 'Rust', md: 'Markdown', css: 'CSS', html: 'HTML', sql: 'SQL', sh: 'Shell', yaml: 'YAML', yml: 'YAML', json: 'JSON', sol: 'Solidity', tf: 'Terraform', hcl: 'Terraform', rb: 'Ruby', java: 'Java', kt: 'Kotlin', c: 'C', cpp: 'C++', cs: 'C#', swift: 'Swift', php: 'PHP', zig: 'Zig' };
const langName = (l: string) => LANG[l] ?? l.charAt(0).toUpperCase() + l.slice(1);

function Languages({ code }: { code: CodeIntel }) {
  const rows = Object.entries(code.project.langs ?? {}).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, FIRST_LANGS);
  if (rows.length === 0) return null;
  return (
    <Plate title="Languages">
      <ul className="cr-rows">
        {rows.map(([l, n]) => (
          <li key={l} className="cr-row cr-over-lang"><b>{langName(l)}</b><em>{plural(n, 'file')}</em><u aria-hidden="true"><i style={{ width: `${(n / rows[0][1]) * 100}%` }} /></u></li>
        ))}
      </ul>
    </Plate>
  );
}

function Settled({ projectId, onView }: { projectId: string; onView: OverviewProps['onView'] }) {
  const [read, setRead] = useState<Decision[] | null>(null);
  useEffect(() => {
    let on = true;
    getDecisions({ project: projectId }).then((d) => { if (on) setRead(d.decisions); }).catch(() => { if (on) setRead([]); });
    return () => { on = false; };
  }, [projectId]);
  if (!read) return null;
  const decisions = read.filter((d) => d.known);
  return (
    <Plate title="Decisions" tools={<button type="button" className="cr-link" onClick={() => onView('knowledge')}>{decisions.length > 0 ? 'All decisions' : 'Record one'}</button>}>
      {decisions.length === 0 ? <p className="cr-cv-quiet">No decision is recorded for this project.</p> : (
        <dl className="cr-over-decided">
          {decisions.slice(0, 5).map((d) => <div key={d.area}><dt>{d.area.replace(/[_-]/g, ' ')}</dt><dd>{d.value}</dd></div>)}
        </dl>
      )}
    </Plate>
  );
}
