// Live sessions: what each AI session does now, who waits for whom, and the
// messages between them.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { getLiveSession, getLiveSessions, getStoppedSessions, sendLiveMessage, type LiveSession, type SessionMessage } from '../services/api';
import { useUrlState } from '../services/url-state';
import { toolFromSessionId } from '../services/tools';
import { shortProject } from '../utils/code-words';
import { placesOf } from '../utils/decision-words';
import { KIND_WORD, STATE_WORD, nameOf, oldestFirst, openLine, openQuestions, orderLive, projectIdOf, toolOfLive, type OpenQuestion } from '../utils/live-words';
import { Button, Chip, Icon, Note, Page, Plate, SegmentedControl, ToolBadge } from './primitives';
import { CopyPrompt, plural, since } from './WorkParts';
import { pollWhileVisible } from '../utils/poll';

const POLL_MS = 15_000;
const MESSAGE_LIMIT = 50;
const SHOWS = [{ value: 'running', label: 'Running' }, { value: 'ended', label: 'Ended' }];
const EXAMPLE = 'List my other live sessions. Ask the one that works on the API which endpoints changed today, and wait for its answer.';

interface PageProps {
  tree: Parameters<typeof placesOf>[0];
  onOpenSession: (id: string) => void;
  onOpenProject: (id: string) => void;
  onOpenTask: (id: string) => void;
  onConnect: () => void;
}

const failure = (e: unknown, words: string) => (e instanceof Error && e.message ? e.message : words);

export function SessionsView({ tree, onOpenSession, onOpenProject, onOpenTask, onConnect }: PageProps) {
  const [sessions, setSessions] = useState<LiveSession[] | null>(null);
  const [stopped, setStopped] = useState<LiveSession[]>([]);
  const [error, setError] = useState('');
  const [show, setShow] = useUrlState('state', 'running', { valid: (v) => v === 'ended', clearOnUnmount: true });
  const [project, setProject] = useUrlState('in', '', { clearOnUnmount: true });
  const [openId, setOpenId] = useUrlState('live', '', { push: true, clearOnUnmount: true });
  const ended = show === 'ended';

  const load = useCallback(async () => {
    try {
      const [all, lost] = await Promise.all([getLiveSessions({ includeEnded: ended, limit: 200 }), getStoppedSessions()]);
      setStopped(lost);
      setSessions(all.filter((s) => (s.state === 'ended') === ended));
      setError('');
    } catch (e) {
      setError(failure(e, 'The live sessions did not load.'));
    }
  }, [ended]);
  useEffect(() => {
    setSessions(null);
    void load();
    return pollWhileVisible(load, POLL_MS);
  }, [load]);

  const projects = useMemo(() => [...new Set((sessions ?? []).map((s) => s.project).filter((p): p is string => !!p))].sort(), [sessions]);
  const shown = useMemo(() => orderLive((sessions ?? []).filter((s) => !project || s.project === project)), [sessions, project]);
  const questions = useMemo(() => openQuestions(shown.map((r) => r.session)), [shown]);
  const projectIds = useMemo(() => placesOf(tree).filter((p) => p.kind === 'project').map((p) => p.id), [tree]);
  const names = useMemo(() => new Map((sessions ?? []).map((s) => [s.sessionId, nameOf(s)])), [sessions]);

  return (
    <Page
      title="Live sessions"
      lead="What your AI sessions do now, and the messages between them."
      data-testid="sessions-view"
      tools={<SegmentedControl label="Which sessions" options={SHOWS} value={show} onChange={(v) => { setOpenId(''); setShow(v); }} />}
    >
      {(projects.length > 1 || project) && (
        <div className="cr-find-filters">
          <select className="cr-select" aria-label="Project" value={project} onChange={(e) => setProject(e.target.value)}>
            <option value="">All projects</option>
            {[...new Set([...projects, ...(project ? [project] : [])])].map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
        </div>
      )}
      <div className="cr-cols cr-live" data-open={openId ? '' : undefined}>
        <div>
          {!ended && <Stopped rows={stopped.filter((s) => !project || s.project === project)} />}
          <Plate className="cr-figure-sessions" data-testid="sessions-plate" title={sessions ? plural(shown.length, ended ? 'ended session' : 'running session') : 'Sessions'}>
            {error && <p role="alert" className="cr-work-error">{error} <button type="button" className="cr-link" onClick={() => void load()}>Try again</button></p>}
            {!sessions && !error && <p role="status" className="cr-cv-quiet">Loading…</p>}
            {sessions && shown.length === 0 && (
              <div className="cr-live-none" data-testid="sessions-empty">
                <p className="cr-cv-quiet">{project ? 'No session of this project is here.' : ended ? 'No session has ended yet.' : 'Nothing runs now. Start Claude Code, Codex or another AI tool on a connected computer. Its session shows here after your first prompt.'}</p>
                {!ended && !project && <Button onClick={onConnect}>Connect a computer</Button>}
              </div>
            )}
            <ul className="cr-rows">
              {shown.map(({ session: s, child }) => (
                <li key={s.sessionId} data-child={child || undefined}>
                  <SessionLine s={s} current={s.sessionId === openId} onOpen={() => setOpenId(s.sessionId === openId ? '' : s.sessionId)} />
                </li>
              ))}
            </ul>
          </Plate>
        </div>
        <div>
          {openId
            ? <Detail key={openId} id={openId} listed={sessions?.find((s) => s.sessionId === openId)} names={names} projectIds={projectIds}
                onClose={() => setOpenId('')} onSelect={setOpenId} onOpenSession={onOpenSession} onOpenProject={onOpenProject} onOpenTask={onOpenTask} />
            : !ended && <Questions rows={questions} onSelect={setOpenId} />}
        </div>
      </div>
    </Page>
  );
}

/** The sessions that a reboot stopped, each with the command that opens it again. */
function Stopped({ rows }: { rows: LiveSession[] }) {
  if (rows.length === 0) return null;
  return (
    <Plate title={`${plural(rows.length, 'session')} stopped by a reboot`} data-testid="stopped-plate">
      <Note cmd="chat-recall revive">Run this on the computer that restarted. It opens the Zellij and tmux sessions in their earlier panes. For a session of a plain terminal, copy its command.</Note>
      <ul className="cr-rows">
        {rows.map((s) => {
          const line = openLine(s);
          return (
            <li key={s.sessionId} className="cr-row" data-testid="stopped-session-row">
              <b>{nameOf(s)}</b>
              {line ? <CopyPrompt text={line} title={line} label="Copy command" variant="secondary" /> : <span />}
              <span className="cr-live-doing">{s.doing ?? s.cwd ?? s.sessionId}</span>
              <small className="cr-live-facts">
                <ToolBadge tool={toolFromSessionId(s.sessionId)} size="sm" />
                {s.pane && <span>{s.pane}</span>}
                {s.stoppedAt && <span>Stopped {since(s.stoppedAt)}</span>}
              </small>
            </li>
          );
        })}
      </ul>
    </Plate>
  );
}

function SessionLine({ s, current, onOpen }: { s: LiveSession; current: boolean; onOpen: () => void }) {
  const state = STATE_WORD[s.state];
  const waits = s.waitingFor?.[0];
  const owes = s.owes?.length ?? 0;
  return (
    <button type="button" className="cr-row cr-live-row" data-testid="live-session-row" aria-pressed={current} onClick={onOpen}>
      <b><span>{nameOf(s)}</span></b>
      <Chip size="sm" kind={state.kind}>{state.label}</Chip>
      <span className="cr-live-doing">{s.cards?.[0]?.title ?? s.doing ?? 'No description yet'}</span>
      <small className="cr-live-facts">
        <ToolBadge tool={toolOfLive(s)} size="sm" />
        {s.project && <span>{shortProject(s.project)}</span>}
        <span>{since(s.lastSeen ?? s.updatedAt)}</span>
      </small>
      {(waits || owes > 0 || s.unread > 0) && (
        <small className="cr-live-facts cr-live-open">
          {waits && <span>Waits for {nameOf({ label: waits.label, sessionId: waits.session })}</span>}
          {owes > 0 && <span>{plural(owes, 'question')} to answer</span>}
          {s.unread > 0 && <span>{s.unread} unread</span>}
        </small>
      )}
    </button>
  );
}

function Questions({ rows, onSelect }: { rows: OpenQuestion[]; onSelect: (id: string) => void }) {
  return (
    <>
      <Plate title="Waiting for an answer" data-testid="sessions-questions">
        {rows.length === 0 ? <p className="cr-cv-quiet">No session waits for another one.</p> : (
          <ul className="cr-rows">
            {rows.map((q) => (
              <li key={q.ask.id}>
                <button type="button" className="cr-row" onClick={() => onSelect(q.toId)}>
                  <b>{q.from} asked {q.to}</b>
                  {q.ask.kind === 'blocked' ? <Chip size="sm" kind="err">Blocked</Chip> : <span />}
                  <small>{q.ask.topic ?? ''}</small>
                  <small>{since(q.ask.createdAt)}</small>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Plate>
      <Plate title="Let two sessions work together">
        <p className="cr-dec-note">Your sessions can ask each other questions and hand over work. Tell one of them in your own words, for example:</p>
        <blockquote className="cr-live-say">{EXAMPLE}</blockquote>
        <CopyPrompt text={EXAMPLE} variant="secondary" />
      </Plate>
    </>
  );
}

interface DetailProps extends Pick<PageProps, 'onOpenSession' | 'onOpenProject' | 'onOpenTask'> {
  id: string; listed?: LiveSession; names: Map<string, string>; projectIds: string[]; onClose: () => void; onSelect: (id: string) => void;
}

function Detail({ id, listed, names, projectIds, onClose, onSelect, onOpenSession, onOpenProject, onOpenTask }: DetailProps) {
  const [data, setData] = useState<{ session: LiveSession; messages: SessionMessage[] } | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      const d = await getLiveSession(id, MESSAGE_LIMIT);
      setData({ session: d.session, messages: oldestFirst(d.messages) });
      setError('');
    } catch (e) {
      setError(failure(e, 'The messages of this session did not load.'));
    }
  }, [id]);
  useEffect(() => {
    void load();
    return pollWhileVisible(load, POLL_MS);
  }, [load]);

  const s = data?.session ?? listed;
  const cards = listed?.cards ?? s?.cards ?? [];
  const messages = data?.messages;
  // `from` is empty for a message that no session sent: a person wrote it.
  const nameFor = (sid: string | null) => (!sid ? 'You' : sid === id && s ? nameOf(s) : names.get(sid) ?? nameOf({ label: null, sessionId: sid }));
  const projectId = projectIdOf(s?.project ?? null, projectIds);

  return (
    <>
      <Plate title={s ? nameOf(s) : 'Session'} tools={<button type="button" className="cr-link" onClick={onClose}>Close</button>} data-testid="live-session-detail">
        {s && (
          <>
            {s.doing && <p className="cr-live-now">{s.doing}</p>}
            <dl className="cr-live-about">
              <dt>State</dt><dd>{STATE_WORD[s.state].label}, seen {since(s.lastSeen ?? s.updatedAt)}</dd>
              {s.project && <><dt>Project</dt><dd>{projectId ? <button type="button" className="cr-link" onClick={() => onOpenProject(projectId)}>{s.project}</button> : s.project}</dd></>}
              {s.cwd && <><dt>Folder</dt><dd><code>{s.cwd}</code></dd></>}
              {s.parentSession && <><dt>Started by</dt><dd><button type="button" className="cr-link" onClick={() => onSelect(s.parentSession!)}>{nameFor(s.parentSession)}</button></dd></>}
              {cards.length > 0 && <><dt>{cards.length === 1 ? 'Task' : 'Tasks'}</dt><dd>{cards.map((c) => <button key={c.id} type="button" className="cr-link" onClick={() => onOpenTask(c.id)}>{c.title}</button>)}</dd></>}
              <dt>Started</dt><dd>{since(s.startedAt)}</dd>
            </dl>
            <Button onClick={() => onOpenSession(id)}>Read the conversation</Button>
          </>
        )}
      </Plate>
      <Plate className="cr-figure-messages" data-testid="messages-plate" title="Messages">
        {error && <p role="alert" className="cr-work-error">{error} <button type="button" className="cr-link" onClick={() => void load()}>Try again</button></p>}
        {!messages && !error && <p role="status" className="cr-cv-quiet">Loading…</p>}
        {messages?.length === 0 && <p className="cr-cv-quiet" data-testid="sessions-empty">This session has no messages yet.</p>}
        {messages && messages.length > 0 && (
          <ol className="cr-live-thread">
            {messages.map((m) => {
              const kind = KIND_WORD[m.kind];
              const open = (m.kind === 'ask' || m.kind === 'blocked') && !m.answeredAt;
              return (
                <li key={m.id} data-testid="session-message" data-out={m.fromSession === id || undefined}>
                  <div className="cr-live-who">
                    <b>{nameFor(m.fromSession)}</b><Icon name="arrowRight" size={14} /><span>{nameFor(m.toSession)}</span>
                    {kind && <Chip size="sm" kind={kind.kind}>{kind.label}</Chip>}
                    <time dateTime={new Date(m.createdAt).toISOString()} title={new Date(m.createdAt).toLocaleString()}>{since(m.createdAt)}</time>
                  </div>
                  <p data-testid="session-message-body">{m.body}</p>
                  {(m.topic || open || !m.deliveredAt) && <small>{[m.topic, open && 'No answer yet', !m.deliveredAt && 'Not read yet'].filter(Boolean).join('. ')}</small>}
                </li>
              );
            })}
          </ol>
        )}
        {messages?.length === MESSAGE_LIMIT && <p className="cr-dec-note">These are the latest {MESSAGE_LIMIT} messages.</p>}
        {s && s.state !== 'ended' && <Write to={id} name={nameOf(s)} onSent={load} />}
      </Plate>
    </>
  );
}

function Write({ to, name, onSent }: { to: string; name: string; onSent: () => Promise<void> }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const send = async () => {
    setBusy(true);
    setError('');
    try {
      await sendLiveMessage(to, text.trim());
      setText('');
      await onSent();
    } catch (e) {
      setError(failure(e, 'The message was not sent.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="cr-live-write" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <label htmlFor="live-message">Write to {name}</label>
      <textarea id="live-message" className="cr-textarea" rows={3} maxLength={16000} value={text} onChange={(e) => setText(e.target.value)} />
      {error && <p role="alert" className="cr-work-error">{error}</p>}
      <Button type="submit" variant="primary" disabled={busy || !text.trim()}>{busy ? 'Sending…' : 'Send message'}</Button>
    </form>
  );
}
