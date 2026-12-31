// The secrets that were found in conversations: which ones, how serious, where
// they are, and what to do about each.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { SecretSeverity } from '@chat-recall/engine/core/secret-classify.js';
import { dismissSecret, getDistinctSecrets, getFlaggedSessions, undismissSecret, writeSecurityTasks, type FlaggedSession } from '../services/api';
import { useUrlState } from '../services/url-state';
import { shortProject } from '../utils/code-words';
import { DONE_WORD, filterSecrets, levelOf, LEVELS, listSecrets, projectCounts, secretPrompt, secretWeeks, tail, type FoundSecret, type Secret } from '../utils/secret-words';
import { Bars, Legend } from './charts';
import { Button, Chip, Icon, Input, Page, Plate, SegmentedControl, Tabs } from './primitives';
import SecretRules from './SecretRules';
import { AddTask, CopyPrompt, plural, PromptText, since } from './WorkParts';
import { countOf } from '../utils/group';

const FIRST = 20;
type Mark = 'rotated' | 'false_positive' | 'dismissed';
interface TreeNode { fullPath: string; projectPath?: string; children: TreeNode[] }

interface Props {
  tree: TreeNode[];
  onOpenLine: (sessionId: string, line: number) => void;
  /** Show the secrets of one conversation. The page reads it once. */
  focusSession?: string | null;
  onFocusRead?: () => void;
}

/** The board files a task under the id of a project. A finding holds its folder. */
function projectIdOf(tree: TreeNode[], folder: string): string {
  for (const n of tree) {
    if (n.fullPath === folder || n.projectPath === folder) return n.fullPath;
    const below = projectIdOf(n.children, folder);
    if (below) return below;
  }
  return '';
}

export default function SecurityExplorer(props: Props) {
  const [tab, setTab] = useUrlState('show', 'secrets', { valid: (v) => v === 'secrets' || v === 'rules', clearOnUnmount: true });
  return (
    <Page title="Security" lead="Passwords and keys that were found in your conversations." data-testid="security-page">
      <Tabs label="Secrets and rules" value={tab} onChange={setTab} options={[{ value: 'secrets', label: 'Secrets' }, { value: 'rules', label: 'Rules' }]} />
      {tab === 'secrets' ? <Secrets {...props} /> : <SecretRules />}
    </Page>
  );
}

function Secrets({ tree, onOpenLine, focusSession, onFocusRead }: Props) {
  const [found, setFound] = useState<FoundSecret[] | null>(null);
  const [sessions, setSessions] = useState<FlaggedSession[]>([]);
  const [failed, setFailed] = useState(false);
  const [note, setNote] = useState<{ text: string; undo?: Secret } | null>(null);
  const [state, setState] = useUrlState('state', 'open', { valid: (v) => v === 'open' || v === 'done', clearOnUnmount: true });
  const [level, setLevel] = useUrlState('severity', '', { valid: (v) => LEVELS.some((l) => l.id === v), clearOnUnmount: true });
  const [project, setProject] = useUrlState('in', '', { clearOnUnmount: true });
  const [text, setText] = useUrlState('find', '', { clearOnUnmount: true });
  const [from, setFrom] = useUrlState('from', '', { clearOnUnmount: true });
  const [open, setOpen] = useUrlState('secret', '', { clearOnUnmount: true });
  const [all, setAll] = useState(false);

  useEffect(() => { if (focusSession) { setFrom(focusSession); onFocusRead?.(); } }, [focusSession]); // eslint-disable-line react-hooks/exhaustive-deps -- runs for a new session only; the callback is new at each render
  const load = useCallback(async () => {
    try {
      const [d, s] = await Promise.all([getDistinctSecrets(true), getFlaggedSessions(1)]);
      setFound(d.secrets);
      setSessions(s.sessions);
      setFailed(false);
    } catch { setFailed(true); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const secrets = useMemo(() => listSecrets(found ?? [], sessions), [found, sessions]);
  const titles = useMemo(() => new Map(sessions.map((s) => [s.sessionId, s.title])), [sessions]);
  if (failed && !found) return <Plate title="The secrets did not load"><Button onClick={load}>Try again</Button></Plate>;
  if (!found) return <p role="status" className="cr-cv-quiet">Loading the secrets…</p>;

  const real = secrets.filter((s) => s.type.severity !== 'noise');
  const waiting = real.filter((s) => !s.dismissal);
  const inState = secrets.filter((s) => !!s.dismissal === (state === 'done'));
  const scoped = filterSecrets(inState, { project, text, session: from });
  // A weak match is on the page only when its own filter is on.
  const byLevel = countOf(scoped, (s) => s.type.severity);
  const rows = scoped.filter((s) => (level ? s.type.severity === level : s.type.severity !== 'noise' || state === 'done'));
  const shown = all ? rows : rows.slice(0, FIRST);
  const projects = projectCounts(waiting);
  const picks = [...new Set(secrets.flatMap((s) => s.sessions.map((x) => x.project)).filter(Boolean))].sort((a, b) => shortProject(a).localeCompare(shortProject(b)));
  const filtered = !!(level || project || text || from);
  const clear = () => { setLevel(''); setProject(''); setText(''); setFrom(''); };

  const mark = async (s: Secret, status: Mark | null) => {
    const before = found;
    setNote(null);
    setFound(before.map((x) => (x.preview === s.preview ? { ...x, dismissal: status ? { status, reason: null, dismissed_at: Date.now() } : null } : x)));
    setOpen('');
    try {
      if (status) await dismissSecret(s.preview, status); else await undismissSecret(s.preview);
      setNote({ text: `${s.name}, ends in ${tail(s.preview)}: ${status ? DONE_WORD[status].toLowerCase() : 'open again'}.`, undo: status ? s : undefined });
    } catch {
      setFound(before);
      setNote({ text: 'The change was not saved. Try again.' });
    }
  };

  if (secrets.length === 0) return <Plate title="No secret was found"><p className="cr-cv-quiet">Each new conversation is checked when it syncs.</p></Plate>;
  return (
    <div className="cr-cols cr-sec">
      <div>
        <Plate
          title={state === 'done' ? 'Done' : rows.length === 0 ? 'No open secret' : `${plural(rows.length, 'open secret')}`}
          tools={<SegmentedControl size="sm" label="State" value={state} onChange={(v) => { setState(v); setOpen(''); setAll(false); }} options={[{ value: 'open', label: 'Open' }, { value: 'done', label: 'Done' }]} />}
          data-testid="secret-list"
        >
          <div className="cr-find-filters">
            <div className="cr-cv-moods" role="group" aria-label="How serious">
              {LEVELS.map((l) => {
                const n = byLevel.get(l.id) ?? 0;
                return (
                  <button key={l.id} type="button" className="cr-pill" aria-pressed={level === l.id} disabled={n === 0 && level !== l.id} onClick={() => { setLevel(level === l.id ? '' : l.id); setAll(false); }}>
                    <i style={{ background: l.color }} />{l.label} <b>{n.toLocaleString()}</b>
                  </button>
                );
              })}
            </div>
            <div className="cr-find-more">
              <Input type="search" icon="search" placeholder="Find a secret" aria-label="Find a secret" value={text} onChange={(e) => setText(e.target.value)} onClear={() => setText('')} />
              {picks.length > 1 && (
                <select className="cr-select" aria-label="Project" value={project} onChange={(e) => setProject(e.target.value)}>
                  <option value="">All projects</option>
                  {picks.map((p) => <option key={p} value={p}>{shortProject(p)}</option>)}
                </select>
              )}
            </div>
            {from && (
              <p className="cr-sec-from">
                <span>Only from {titles.get(from) ? <b>{titles.get(from)}</b> : 'one conversation'}</span>
                <button type="button" className="cr-link" onClick={() => setFrom('')}>Show all</button>
              </p>
            )}
          </div>
          {note && (
            <p role="status" className="cr-sec-note">
              <span>{note.text}</span>
              {note.undo && <button type="button" className="cr-link" onClick={() => note.undo && mark(note.undo, null)}>Undo</button>}
            </p>
          )}
          {state === 'open' && rows.length > 1 && level !== 'noise' && (
            <div className="cr-cv-actions cr-sec-all"><CopyPrompt text={secretPrompt(rows)} label={`Copy a prompt for ${rows.length === 2 ? 'both' : `all ${rows.length}`}`} variant="secondary" /></div>
          )}
          {rows.length === 0 ? (
            <div className="cr-sec-none">
              <p className="cr-cv-quiet">{filtered ? 'No secret matches these filters.' : state === 'done' ? 'You have not replaced or dismissed a secret yet.' : 'Every secret that was found is handled.'}</p>
              {filtered && <Button onClick={clear}>Clear the filters</Button>}
            </div>
          ) : (
            <ul className="cr-rows">
              {shown.map((s) => (
                <li key={s.key}>
                  <Head s={s} open={open === s.key} onToggle={() => setOpen(open === s.key ? '' : s.key)} />
                  {open === s.key && <Detail s={s} titles={titles} projectId={projectIdOf(tree, s.sessions.find((x) => x.project)?.project ?? '')} onMark={(m) => mark(s, m)} onOpenLine={onOpenLine} />}
                </li>
              ))}
            </ul>
          )}
          {rows.length > FIRST && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${rows.length}`}</button>}
        </Plate>
      </div>
      <div>
        <Weeks rows={real} />
        {projects.length > 0 && <Projects rows={projects} picked={project} onPick={(p) => { setState('open'); setProject(project === p ? '' : p); }} />}
      </div>
    </div>
  );
}

function Head({ s, open, onToggle }: { s: Secret; open: boolean; onToggle: () => void }) {
  const level = levelOf(s.type.severity);
  return (
    <button type="button" className="cr-row cr-find-row" aria-expanded={open} onClick={onToggle}>
      <b><Icon name={open ? 'chevronDown' : 'chevronRight'} size={16} />{s.name}</b>
      {s.dismissal ? <Chip kind={s.dismissal.status === 'rotated' ? 'ok' : 'neutral'} size="sm">{DONE_WORD[s.dismissal.status] ?? 'Done'}</Chip>
        : s.verified === true ? <Chip kind="err" size="sm">Still works</Chip>
          : <Chip kind={level.kind} size="sm">{level.label}</Chip>}
      <small>Ends in <code>{tail(s.preview)}</code>, in {plural(s.sessionCount, 'conversation')}</small>
      <small>{since(s.dismissal?.dismissed_at ?? s.at)}</small>
    </button>
  );
}

function Detail({ s, titles, projectId, onMark, onOpenLine }: { s: Secret; titles: Map<string, string>; projectId: string; onMark: (m: Mark | null) => void; onOpenLine: Props['onOpenLine'] }) {
  const [all, setAll] = useState(false);
  const places = all ? s.sessions : s.sessions.slice(0, 5);
  const prompt = secretPrompt([s]);
  return (
    <div className="cr-work-body">
      <p>{s.type.impact}</p>
      {s.dismissal?.status === 'rotated' && s.verified === true && <p className="cr-sec-warn">It still worked at the last check. Make sure that the old one is turned off.</p>}
      {s.dismissal ? (
        <div className="cr-cv-actions"><Button onClick={() => onMark(null)}>Open it again</Button></div>
      ) : (
        <>
          <div className="cr-cv-actions">
            {s.type.rotateUrl && <a className="cr-btn" data-variant="primary" href={s.type.rotateUrl} target="_blank" rel="noreferrer">Replace it at {new URL(s.type.rotateUrl).hostname.replace(/^(www|console|dashboard|app|api)\./, '')}</a>}
            <CopyPrompt text={prompt} variant={s.type.rotateUrl ? 'secondary' : 'primary'} />
            <AddTask title={`Replace the leaked ${s.name} that ends in ${tail(s.preview)}`} description={prompt} projectId={projectId} />
          </div>
          <div className="cr-cv-actions">
            <Button onClick={() => onMark('rotated')} icon="check">I replaced it</Button>
            <Button variant="ghost" onClick={() => onMark('false_positive')}>Not a secret</Button>
            <Button variant="ghost" onClick={() => onMark('dismissed')}>Ignore it</Button>
          </div>
        </>
      )}
      <h3>Where it is</h3>
      <ul className="cr-sec-places">
        {places.map((x) => (
          <li key={x.sessionId}>
            <b>{titles.get(x.sessionId) || 'Untitled conversation'}</b>
            {x.project && <small>{shortProject(x.project)}</small>}
            <span>{x.lines.slice(0, 6).map((n) => <button key={n} type="button" className="cr-link" onClick={() => onOpenLine(x.sessionId, n)}>Line {n}</button>)}{x.lines.length > 6 && <small>and {x.lines.length - 6} more</small>}</span>
          </li>
        ))}
      </ul>
      {s.sessions.length > 5 && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${s.sessions.length} conversations`}</button>}
      <PromptText text={prompt} />
    </div>
  );
}

const SHOWN: SecretSeverity[] = ['critical', 'high', 'medium'];
const day = (ms: number) => new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short' });

function Weeks({ rows }: { rows: Secret[] }) {
  const weeks = secretWeeks(rows, Date.now());
  const sum = (id: SecretSeverity) => weeks.reduce((n, w) => n + w.counts[id], 0);
  if (SHOWN.every((id) => sum(id) === 0)) return null;
  return (
    <Plate title="New secrets each week" caption="By the date of the first conversation that holds the secret.">
      <Bars
        label="New secrets each week" height={110}
        columns={weeks.map((w, i) => {
          const n = SHOWN.reduce((a, id) => a + w.counts[id], 0);
          return {
            key: String(i), label: i === 0 || i === 6 ? day(w.start) : i === weeks.length - 1 ? 'Now' : '',
            title: `Week from ${day(w.start)}: ${plural(n, 'new secret')}`, value: n > 0 ? String(n) : undefined,
            parts: SHOWN.map((id) => ({ color: levelOf(id).color, value: w.counts[id] })),
          };
        })}
      />
      <Legend rows={SHOWN.filter((id) => sum(id) > 0).map((id) => ({ key: id, color: levelOf(id).color, name: levelOf(id).label, value: sum(id) }))} />
    </Plate>
  );
}

function Projects({ rows, picked, onPick }: { rows: ReturnType<typeof projectCounts>; picked: string; onPick: (p: string) => void }) {
  const [all, setAll] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => setMessage(''), [picked]);
  const max = Math.max(1, ...rows.map((r) => r.count));
  const write = async () => {
    setBusy(true);
    try {
      const r = await writeSecurityTasks(picked);
      setMessage(r.queued ? `SECURITY_TASKS.md will be in the project within a minute, with ${plural(r.open ?? 0, 'open secret')}.` : 'This project has no open secret to write.');
    } catch { setMessage('The file was not written. Try again.'); }
    finally { setBusy(false); }
  };
  return (
    <Plate title="By project">
      <ul className="cr-rows">
        {(all ? rows : rows.slice(0, 6)).map((r) => (
          <li key={r.project}>
            <button type="button" className="cr-row" aria-pressed={picked === r.project} title={r.project} onClick={() => onPick(r.project)}>
              <b>{shortProject(r.project)}</b>
              <em>{r.count}</em>
              {r.live > 0 && <small className="cr-sec-live">{r.live} still {r.live === 1 ? 'works' : 'work'}</small>}
              <u><i style={{ width: `${(r.count / max) * 100}%` }} /></u>
            </button>
            {picked === r.project && (
              <div className="cr-sec-file">
                <p>Put a checklist in the project. Your AI can work through it and tick off each secret.</p>
                <Button onClick={write} disabled={busy}>{busy ? 'Writing…' : 'Write SECURITY_TASKS.md'}</Button>
                {message && <p role="status">{message}</p>}
              </div>
            )}
          </li>
        ))}
      </ul>
      {rows.length > 6 && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${rows.length}`}</button>}
    </Plate>
  );
}
