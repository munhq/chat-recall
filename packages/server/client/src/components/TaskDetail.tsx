// One task: what it asks for, the change that answers it, the conversation that
// did the work, and the comments.
import React, { useCallback, useEffect, useState } from 'react';
import {
  addTaskComment, getSessionCommits, getSessionDiff, getSessionMetadata, getSessionOutcome, getTask, updateTask,
  type SessionCommitsResponse, type SessionDiffResponse, type SessionMetadataResponse, type SessionOutcomeResponse,
  type TeamTask, type TeamTaskComment, type TeamTaskStatus,
} from '../services/api';
import { projectAddress, severityOf, shortProject } from '../utils/code-words';
import { commitUrl, HUMAN_STATUSES, splitSeverity, taskPrompt, TASK_STATUS, WORK_MODES, type WorkMode } from '../utils/task-words';
import { DiffText } from './ConversationChanges';
import { Lines } from './ConversationOverview';
import { Button, Chip, Input, Plate, SegmentedControl } from './primitives';
import { CopyPrompt, plural, PromptText, SessionRows, since } from './WorkParts';

export type Member = { sub: string; email: string | null; role: string };
export const personName = (sub: string | null, members: Member[], mySub: string | null): string => {
  if (!sub) return 'Nobody';
  if (sub === mySub) return 'You';
  return members.find((m) => m.sub === sub)?.email ?? 'A teammate';
};

interface DetailProps {
  id: string;
  /** The task from the list, so that the page has its title at once. */
  known?: TeamTask;
  members: Member[];
  mySub: string | null;
  /** The status that a drop on the board asked for. The page asks for the reason. */
  asked?: 'closed' | 'rejected';
  onChanged: () => void | Promise<void>;
  onBack: () => void;
  onOpenSession: (id: string) => void;
  onOpenProject: (id: string) => void;
}

export default function TaskDetail({ id, known, members, mySub, asked, onChanged, onBack, onOpenSession, onOpenProject }: DetailProps) {
  const [task, setTask] = useState<TeamTask | null>(known ?? null);
  const [comments, setComments] = useState<TeamTaskComment[]>([]);
  const [asking, setAsking] = useState<TeamTaskStatus | null>(asked ?? null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await getTask(id);
      if (r.task) setTask(r.task);
      setComments(r.comments ?? []);
    } catch { setError('This task did not load. It can belong to another account.'); }
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  const change = async (patch: Parameters<typeof updateTask>[1], after?: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await updateTask(id, patch);
      await after?.();
      setAsking(null);
      await Promise.all([load(), onChanged()]);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  const setStatus = (status: TeamTaskStatus) => {
    if (status === 'closed' || status === 'rejected') setAsking(status);
    else { setAsking(null); void change({ status }); }
  };
  const leave = (status: TeamTaskStatus, reason: string) => change(
    status === 'closed' ? { status, closedReason: reason } : { status },
    // A rejected task has no field for its reason, so a comment keeps it.
    status === 'rejected' ? () => addTaskComment(id, `Rejected: ${reason}`) : undefined,
  );

  if (!task) {
    return (
      <Shell onBack={onBack} title={error ? 'Task not found' : 'Loading the task…'}>
        {error && <p role="alert" className="cr-cv-quiet">{error}</p>}
      </Shell>
    );
  }
  const { sev, text } = splitSeverity(task.title);
  const status = TASK_STATUS[task.status];
  const earned = task.status === 'done' || task.status === 'in_progress';
  return (
    <Shell
      onBack={onBack} title={text}
      where={(
        <>
          <Chip kind={status.kind}>{status.label}</Chip>
          {sev && <Chip kind={severityOf(sev).kind}>{severityOf(sev).label}</Chip>}
          {task.projectId && <button type="button" className="cr-link" title={projectAddress(task.projectId)} onClick={() => onOpenProject(task.projectId)}>{shortProject(task.projectId)}</button>}
          <span>{task.linkedFindingId || task.createdBy === 'auto-tasks' ? 'Added from a code finding' : `Added by ${personName(task.createdBy, members, mySub).replace(/^You$/, 'you').replace(/^A /, 'a ')}`} {since(task.createdAt)}</span>
          {task.due != null && <span data-late={task.due < Date.now() && task.status !== 'done' ? '' : undefined}>Due {new Date(task.due).toLocaleDateString()}</span>}
        </>
      )}
    >
      {error && <p role="alert" className="cr-work-error">{error}</p>}
      <div className="cr-cols cr-task-cols">
        <div>
          {task.closedReason && task.status === 'closed' && (
            <Plate title="Why it was closed"><p className="cr-task-text" data-testid={`closed-why-${id}`}>{task.closedReason}</p></Plate>
          )}
          {(earned || task.doneEvidence) && <Evidence task={task} />}
          <Plate title="What it asks for">
            {task.description
              ? <p className="cr-task-text">{task.description}</p>
              : <p className="cr-cv-quiet">The title is all that was written. Add the details as a comment.</p>}
          </Plate>
          <Comments id={id} comments={comments} name={(sub) => personName(sub, members, mySub)} onAdded={load} />
        </div>
        <div>
          <Plate title="Where it stands">
            <div className="cr-task-set">
              {earned && <p>{task.status === 'done' ? 'Your AI finished this task.' : 'Your AI works on this task. It becomes done when your AI shows the change.'}</p>}
              <label>
                <span>Status</span>
                <select
                  className="cr-select" disabled={busy} aria-label={`Status of ${task.title}`}
                  value={asking ?? (HUMAN_STATUSES.includes(task.status) ? task.status : '')}
                  onChange={(e) => e.target.value && setStatus(e.target.value as TeamTaskStatus)}
                >
                  {!HUMAN_STATUSES.includes(task.status) && <option value="">{status.label}</option>}
                  {HUMAN_STATUSES.map((s) => <option key={s} value={s}>{TASK_STATUS[s].label}</option>)}
                </select>
              </label>
              {asking && <Reason key={asking} status={asking} busy={busy} onCancel={() => setAsking(null)} onConfirm={(reason) => leave(asking, reason)} />}
              {members.length > 0 && (
                <label>
                  <span>Assigned to</span>
                  <select className="cr-select" value={task.assigneeSub ?? ''} disabled={busy} aria-label={`Assignee of ${task.title}`} onChange={(e) => change({ assigneeSub: e.target.value || null })}>
                    <option value="">Nobody</option>
                    {members.map((m) => <option key={m.sub} value={m.sub}>{personName(m.sub, members, mySub)}</option>)}
                  </select>
                </label>
              )}
            </div>
          </Plate>
          {task.linkedSessionId && <Work sessionId={task.linkedSessionId} onOpen={onOpenSession} />}
          {!earned && task.status !== 'closed' && task.status !== 'rejected' && <GiveToAi text={(mode) => taskPrompt(task, mode)} one />}
        </div>
      </div>
    </Shell>
  );
}

function Shell({ onBack, title, where, children }: { onBack: () => void; title: string; where?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="cr-page" data-testid="task-detail">
      <div className="cr-page-in">
        <header className="cr-task-head">
          <Button variant="ghost" icon="chevronLeft" onClick={onBack}>Tasks</Button>
          <h1>{title}</h1>
          {where && <div className="cr-cv-where">{where}</div>}
        </header>
        {children}
      </div>
    </div>
  );
}

/** A request for the AI, with a choice of how far it goes. */
export function GiveToAi({ text, one }: { text: (mode: WorkMode) => string; one?: boolean }) {
  const [mode, setMode] = useState<WorkMode>('fix');
  const labels: Record<WorkMode, string> = one
    ? { fix: 'Fix it', pr: 'Open a pull request', report: 'Only report' }
    : { fix: WORK_MODES[0].label, pr: WORK_MODES[1].label, report: WORK_MODES[2].label };
  return (
    <Plate title={one ? 'Give it to your AI' : 'Give these to your AI'} className="cr-task-ai">
      <SegmentedControl label="What the AI does" size="sm" value={mode} onChange={(v) => setMode(v as WorkMode)} options={WORK_MODES.map((m) => ({ value: m.value, label: labels[m.value] }))} />
      <div className="cr-cv-actions"><CopyPrompt text={text(mode)} /></div>
      <PromptText text={text(mode)} />
    </Plate>
  );
}

/** A task that leaves the board says why. */
function Reason({ status, busy, onConfirm, onCancel }: { status: TeamTaskStatus; busy: boolean; onConfirm: (reason: string) => void; onCancel: () => void }) {
  const [text, setText] = useState('');
  const closing = status === 'closed';
  const send = () => { if (text.trim()) onConfirm(text.trim()); };
  return (
    <form className="cr-task-reason" data-testid="reason-prompt" onSubmit={(e) => { e.preventDefault(); send(); }}>
      <label htmlFor="task-reason">{closing ? 'Why does it no longer apply?' : 'Why is it not a problem?'}</label>
      <Input id="task-reason" autoFocus data-testid="reason-input" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') onCancel(); }} />
      {!closing && <small>A rejected finding does not come back as a new task.</small>}
      <div className="cr-cv-actions">
        <Button type="submit" variant="primary" data-testid="reason-confirm" disabled={busy || !text.trim()}>{closing ? 'Close the task' : 'Reject the task'}</Button>
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

/** The start of a commit id, as git shortens it. */
const shaKey = (sha: string): string => sha.slice(0, 7).toLowerCase();
const bare = (f: string): string => f.replace(/^\.?\//, '');

/**
 * The change behind a task. A session can work in several repositories, so this
 * shows only the commits and the files that the task names.
 */
function Evidence({ task }: { task: TeamTask }) {
  const ev = task.doneEvidence;
  const sid = task.linkedSessionId;
  const named = (ev?.commits ?? []).map((c) => c.toLowerCase());
  const files = (ev?.files ?? []).map(bare);
  const [commits, setCommits] = useState<SessionCommitsResponse | null>(null);
  const [diff, setDiff] = useState<SessionDiffResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const wantCommits = !!sid && named.length > 0;
  const wantDiff = !!sid && files.length > 0 && !ev?.diff;
  useEffect(() => {
    let on = true;
    if (wantCommits) getSessionCommits(sid!).then((c) => { if (on) setCommits(c); }).catch(() => { if (on) setFailed(true); });
    if (wantDiff) getSessionDiff(sid!).then((d) => { if (on) setDiff(d); }).catch(() => { if (on) setFailed(true); });
    return () => { on = false; };
  }, [sid, wantCommits, wantDiff]);

  const found = new Map((commits?.repos ?? []).flatMap((r) => r.commits ?? []).map((c) => [shaKey(c.sha), c]));
  const rows = named.map((sha) => ({ sha, commit: found.get(shaKey(sha)) }));
  const changed = (diff?.files ?? []).filter((f) => files.some((w) => bare(f.file) === w || f.file.endsWith(`/${w}`)));
  const plain = files.filter((w) => !changed.some((f) => bare(f.file) === w || f.file.endsWith(`/${w}`)));
  const nothing = !ev?.diff && !ev?.summary && named.length === 0 && files.length === 0;
  return (
    <Plate title={task.status === 'done' ? 'The change' : 'The change so far'} data-testid={`evidence-${task.id}`}>
      {ev?.summary && <p className="cr-task-text">{ev.summary}</p>}
      {rows.length > 0 && (
        <ul className="cr-rows" data-testid={`commits-${task.id}`}>
          {rows.map(({ sha, commit }) => {
            const href = commitUrl(task.projectId, commit?.sha ?? sha);
            const code = <code>{sha.slice(0, 8)}</code>;
            return (
              <li key={sha} className="cr-row">
                <b>{commit?.subject ?? 'Commit'}</b>
                {commit ? <Lines added={commit.linesAdded} removed={commit.linesRemoved} /> : <span />}
                <small>{href ? <a href={href} target="_blank" rel="noreferrer">{code}</a> : code}{commit ? ` by ${commit.authorName}` : ''}</small>
                <small>{commit ? since(commit.authorIso) : ''}</small>
              </li>
            );
          })}
        </ul>
      )}
      {ev?.diff && <div data-testid={`recorded-diff-${task.id}`}><FileDiffs text={ev.diff.slice(0, 200_000)} /></div>}
      {changed.map((f) => (
        <details key={f.file} className="cr-task-file">
          <summary><b>{f.file}</b><Lines added={f.linesAdded} removed={f.linesRemoved} /></summary>
          <DiffText text={f.diff.slice(0, 20_000)} />
        </details>
      ))}
      {plain.length > 0 && !ev?.diff && (
        <ul className="cr-task-files">{plain.map((f) => <li key={f}><code>{f}</code></li>)}</ul>
      )}
      {wantDiff && !diff && !failed && <p className="cr-cv-quiet" role="status">Loading the changed lines…</p>}
      {diff?._computing && <p className="cr-cv-quiet">The server still reads this conversation. Open the task again in a moment.</p>}
      {failed && <p className="cr-cv-quiet">The changed lines did not load.</p>}
      {nothing && (
        <p className="cr-cv-quiet">
          {task.status === 'done'
            ? 'This task does not say which files it changed. The conversation shows everything that was changed in it.'
            : 'Nothing is recorded yet. The conversation shows the work.'}
        </p>
      )}
    </Plate>
  );
}

/** A recorded diff can hold more than one file. Each file gets its name. */
function FileDiffs({ text }: { text: string }) {
  const parts = text.split(/^(?=--- (?:a\/|\/dev\/null))/m).filter((p) => p.trim());
  return (
    <>
      {parts.map((part, i) => {
        const name = /^\+\+\+ b\/(.+)$/m.exec(part)?.[1] ?? /^--- a\/(.+)$/m.exec(part)?.[1];
        // The header of the next file ends the part before it.
        const body = part.replace(/^(diff --git|index |new file mode|deleted file mode|similarity index|rename ).*\n?/gm, '');
        if (!body.trim()) return null;
        return <div key={i} className="cr-task-diff">{name && <h3>{name}</h3>}<DiffText text={body} /></div>;
      })}
    </>
  );
}

function Work({ sessionId, onOpen }: { sessionId: string; onOpen: (id: string) => void }) {
  const [meta, setMeta] = useState<SessionMetadataResponse | null>(null);
  const [outcome, setOutcome] = useState<SessionOutcomeResponse | null>(null);
  useEffect(() => {
    let on = true;
    setMeta(null);
    setOutcome(null);
    getSessionMetadata(sessionId).then((m) => { if (on) setMeta(m); }).catch(() => { /* The row still opens the conversation. */ });
    getSessionOutcome(sessionId).then((o) => { if (on && o.found && !o._computing) setOutcome(o); }).catch(() => { /* The same. */ });
    return () => { on = false; };
  }, [sessionId]);
  return (
    <Plate title="The conversation" caption={outcome && outcome.fileCount > 0 ? 'The numbers cover the whole conversation, not only this task.' : undefined}>
      <SessionRows
        onOpen={onOpen}
        rows={[{
          id: sessionId, title: meta?.userTitle || meta?.toolTitle || meta?.contentPreview?.slice(0, 140) || 'Open the conversation',
          tool: meta?.tool, status: outcome?.status, at: outcome?.endMs, files: outcome?.fileCount, added: outcome?.totalLinesAdded, removed: outcome?.totalLinesRemoved,
        }]}
      />
    </Plate>
  );
}

function Comments({ id, comments, name, onAdded }: { id: string; comments: TeamTaskComment[]; name: (sub: string) => string; onAdded: () => Promise<void> }) {
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const add = async () => {
    if (!body.trim()) return;
    setBusy(true);
    setFailed(false);
    try { await addTaskComment(id, body.trim()); setBody(''); await onAdded(); }
    catch { setFailed(true); }
    finally { setBusy(false); }
  };
  return (
    <Plate title={comments.length ? plural(comments.length, 'comment') : 'Comments'}>
      {comments.length > 0 && (
        <ul className="cr-task-comments">
          {comments.map((c) => <li key={c.id}><b>{name(c.authorSub)}</b> <small>{since(c.createdAt)}</small><p>{c.body}</p></li>)}
        </ul>
      )}
      <form className="cr-task-add" onSubmit={(e) => { e.preventDefault(); void add(); }}>
        <Input aria-label="Write a comment" placeholder="Write a comment" value={body} onChange={(e) => setBody(e.target.value)} />
        <Button type="submit" disabled={busy || !body.trim()}>Send</Button>
      </form>
      {failed && <p role="alert" className="cr-work-error">The comment was not sent.</p>}
    </Plate>
  );
}
