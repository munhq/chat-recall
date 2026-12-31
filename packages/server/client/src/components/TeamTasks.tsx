// The task board: what is to do, what the AI works on, what it finished with the
// change behind it, and what was cancelled. A task opens on its own page.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { createTask, listTasks, updateTask, type TeamTask } from '../services/api';
import { useUrlState } from '../services/url-state';
import { SEVERITIES, severityOf, shortProject } from '../utils/code-words';
import {
  filterTasks, isOpen, sortTasks, splitSeverity, tasksPrompt, TASK_COLUMNS, TASK_STATUS, type ColumnId,
} from '../utils/task-words';
import { Button, Chip, Input, Page, Plate, SegmentedControl } from './primitives';
import TaskDetail, { GiveToAi, personName, type Member } from './TaskDetail';
import TaskRules, { useTaskRules } from './TaskRules';
import { plural, since } from './WorkParts';
import { groupOf } from '../utils/group';

/** Finished columns only grow, so each one shows its newest tasks first. */
const CAP = 12;
/** A request with more tasks than this is more than one conversation can finish. */
const AI_LIMIT = 10;
const DRAG = 'application/x-chat-recall-task';

interface TeamTasksProps {
  members: Member[];
  mySub: string | null;
  onOpenSession: (id: string) => void;
  onOpenProject: (id: string) => void;
}

export default function TeamTasks({ members, mySub, onOpenSession, onOpenProject }: TeamTasksProps) {
  const [tasks, setTasks] = useState<TeamTask[] | null>(null);
  const [error, setError] = useState('');
  const [openId, setOpenId] = useUrlState('task', '', { push: true, clearOnUnmount: true });
  const [layout, setLayout] = useUrlState('layout', 'board', { valid: (v) => v === 'board' || v === 'list', clearOnUnmount: true });
  const [column, setColumn] = useUrlState('column', 'todo', { valid: (v) => TASK_COLUMNS.some((c) => c.id === v), clearOnUnmount: true });
  const [text, setText] = useUrlState('find', '', { clearOnUnmount: true });
  const [project, setProject] = useUrlState('in', '', { clearOnUnmount: true });
  const [severity, setSeverity] = useUrlState('severity', '', { valid: (v) => SEVERITIES.some((s) => s.id === v), clearOnUnmount: true });
  const [who, setWho] = useUrlState('who', '', { clearOnUnmount: true });
  const [panel, setPanel] = useUrlState('open', '', { valid: (v) => v === 'rules' || v === 'ai', clearOnUnmount: true });
  const [all, setAll] = useState<ReadonlySet<ColumnId>>(new Set());
  const [asked, setAsked] = useState<'closed' | undefined>();

  const refresh = useCallback(async () => {
    try { setTasks(await listTasks()); setError(''); }
    catch (e) { setTasks((t) => t ?? []); setError(e instanceof Error ? e.message : String(e)); }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);
  const rules = useTaskRules(refresh);

  const projects = useMemo(() => [...new Set((tasks ?? []).map((t) => t.projectId).filter(Boolean))].sort((a, b) => shortProject(a).localeCompare(shortProject(b))), [tasks]);
  const shown = useMemo(() => filterTasks(tasks ?? [], { text, project, severity, who }, mySub), [tasks, text, project, severity, who, mySub]);
  const byStatus = groupOf(shown, (t) => t.status);
  const columns = TASK_COLUMNS.map((c) => ({ ...c, items: sortTasks(c.has.flatMap((s) => byStatus.get(s) ?? []), c.id) }));
  const todo = columns[0].items;
  const filtered = !!(text || project || severity || who);

  const open = (id: string, why?: 'closed') => { setAsked(why); setOpenId(id); };
  if (openId) {
    return (
      <TaskDetail
        key={openId} id={openId} known={tasks?.find((t) => t.id === openId)} members={members} mySub={mySub} asked={asked}
        onChanged={refresh} onBack={() => open('')} onOpenSession={onOpenSession} onOpenProject={onOpenProject}
      />
    );
  }

  const drop = async (id: string, to: ColumnId) => {
    const task = tasks?.find((t) => t.id === id);
    if (!task || TASK_COLUMNS.find((c) => c.id === to)?.has.includes(task.status)) return;
    if (to === 'cancelled') { open(id, 'closed'); return; }
    if (to !== 'todo') {
      setError(`Only your AI can move a task to "${to === 'done' ? 'Done' : 'In progress'}", because it must link the conversation that does the work.`);
      return;
    }
    const before = tasks;
    setTasks((ts) => (ts ?? []).map((t) => (t.id === id ? { ...t, status: 'todo' } : t)));
    try { await updateTask(id, { status: 'todo' }); setError(''); }
    catch (e) { setTasks(before); setError(e instanceof Error ? e.message : String(e)); }
  };

  const facts = { members, mySub };
  return (
    <Page
      title="Tasks" data-testid="tasks-page"
      lead={tasks && tasks.length > 0 ? `${plural(tasks.filter(isOpen).length, 'open task')}, ${tasks.filter((t) => t.status === 'done').length} done.` : undefined}
      tools={<SegmentedControl label="Layout" value={layout} onChange={setLayout} options={[{ value: 'board', label: 'Board' }, { value: 'list', label: 'List' }]} />}
    >
      <TaskRules rules={rules} open={panel === 'rules'} onOpen={(v) => setPanel(v ? 'rules' : '')} />
      <NewTask projects={projects} members={members} mySub={mySub} onAdded={refresh} />
      {error && <p role="alert" className="cr-work-error">{error}</p>}
      {tasks === null ? <p role="status" className="cr-cv-quiet">Loading the tasks…</p> : tasks.length === 0 ? (
        <Plate title="No tasks yet"><p className="cr-cv-quiet">Write one above, add one from a finding on a project or security page, or turn on the switch at the top.</p></Plate>
      ) : (
        <>
          <div className="cr-find-more cr-task-filters">
            <Input icon="search" aria-label="Search the tasks" placeholder="Search the tasks" value={text} onChange={(e) => setText(e.target.value)} onClear={() => setText('')} />
            {projects.length > 1 && (
              <select className="cr-select" aria-label="Project" value={project} onChange={(e) => setProject(e.target.value)}>
                <option value="">All projects</option>
                {projects.map((p) => <option key={p} value={p}>{shortProject(p)}</option>)}
              </select>
            )}
            <select className="cr-select" aria-label="Severity" value={severity} onChange={(e) => setSeverity(e.target.value)}>
              <option value="">Any severity</option>
              {SEVERITIES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
            </select>
            {members.length > 0 && (
              <select className="cr-select" aria-label="Assigned to" value={who} onChange={(e) => setWho(e.target.value)}>
                <option value="">Anyone</option>
                <option value="me">You</option>
                <option value="none">Nobody</option>
                {members.filter((m) => m.sub !== mySub).map((m) => <option key={m.sub} value={m.sub}>{personName(m.sub, members, mySub)}</option>)}
              </select>
            )}
            {todo.length > 0 && <Button variant="primary" aria-expanded={panel === 'ai'} onClick={() => setPanel(panel === 'ai' ? '' : 'ai')}>Give to your AI</Button>}
          </div>
          {panel === 'ai' && todo.length > 0 && (
            <div>
              <GiveToAi text={(mode) => tasksPrompt(todo.slice(0, AI_LIMIT), mode)} />
              <p className="cr-task-under">
                {todo.length > AI_LIMIT ? `The request holds the first ${AI_LIMIT} of ${todo.length} tasks to do.` : `The request holds ${plural(todo.length, 'task')}.`} The filters above choose which.
              </p>
            </div>
          )}
          {shown.length === 0 && filtered && (
            <Plate title="No task fits these filters"><Button onClick={() => { setText(''); setProject(''); setSeverity(''); setWho(''); }}>Clear the filters</Button></Plate>
          )}
          {shown.length > 0 && (
            <>
              <div className="cr-task-steps" role="group" aria-label="Status">
                {columns.map((c) => (
                  <button key={c.id} type="button" className="cr-pill" aria-pressed={column === c.id} onClick={() => setColumn(c.id)}>{c.label} <b>{c.items.length}</b></button>
                ))}
              </div>
              <div className={layout === 'board' ? 'cr-board' : 'cr-board-list'}>
                {columns.map((c) => (
                  <Column
                    key={c.id} {...c} layout={layout as 'board' | 'list'} current={column === c.id} {...facts}
                    full={all.has(c.id)} onFull={() => setAll((s) => new Set(s).add(c.id))} onOpen={open} onDrop={drop}
                  />
                ))}
              </div>
            </>
          )}
        </>
      )}
    </Page>
  );
}

function NewTask({ projects, members, mySub, onAdded }: { projects: string[]; members: Member[]; mySub: string | null; onAdded: () => Promise<void> }) {
  const [title, setTitle] = useState('');
  const [project, setProject] = useState('');
  const [assignee, setAssignee] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const add = async () => {
    if (!title.trim()) return;
    setBusy(true);
    setError('');
    try {
      await createTask({ title: title.trim(), assigneeSub: assignee || null, ...(project ? { projectId: project } : {}) });
      setTitle('');
      await onAdded();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  return (
    <form className="cr-find-more cr-task-new" onSubmit={(e) => { e.preventDefault(); void add(); }}>
      <Input aria-label="New task" placeholder="Write a new task" value={title} onChange={(e) => setTitle(e.target.value)} />
      {title.trim() && projects.length > 0 && (
        <select className="cr-select" aria-label="Project of the new task" value={project} onChange={(e) => setProject(e.target.value)}>
          <option value="">No project</option>
          {projects.map((p) => <option key={p} value={p}>{shortProject(p)}</option>)}
        </select>
      )}
      {title.trim() && members.length > 0 && (
        <select className="cr-select" aria-label="Assign the new task to" value={assignee} onChange={(e) => setAssignee(e.target.value)}>
          <option value="">Nobody</option>
          {members.map((m) => <option key={m.sub} value={m.sub}>{personName(m.sub, members, mySub)}</option>)}
        </select>
      )}
      <Button type="submit" icon="plus" disabled={busy || !title.trim()}>Add task</Button>
      {error && <p role="alert" className="cr-work-error">{error}</p>}
    </form>
  );
}

interface ColumnProps {
  id: ColumnId;
  label: string;
  empty: string;
  items: TeamTask[];
  layout: 'board' | 'list';
  /** The column that a phone shows. */
  current: boolean;
  members: Member[];
  mySub: string | null;
  full: boolean;
  onFull: () => void;
  onOpen: (id: string) => void;
  onDrop: (id: string, to: ColumnId) => void;
}

function Column({ id, label, empty, items, layout, current, members, mySub, full, onFull, onOpen, onDrop }: ColumnProps) {
  const [over, setOver] = useState(false);
  const limit = full || id === 'todo' || id === 'in_progress' ? items.length : CAP;
  const board = layout === 'board';
  if (!board && items.length === 0) return null;
  return (
    <section
      className={board ? 'cr-board-col' : 'cr-plate'} data-current={current ? '' : undefined} data-over={over ? '' : undefined} data-testid={`column-${id}`}
      onDragOver={board ? (e) => { e.preventDefault(); setOver(true); } : undefined}
      onDragLeave={board ? () => setOver(false) : undefined}
      onDrop={board ? (e) => { e.preventDefault(); setOver(false); const t = e.dataTransfer.getData(DRAG); if (t) onDrop(t, id); } : undefined}
    >
      <h2 className="cr-board-h">{label} <span>{items.length}</span></h2>
      {items.length === 0 && <p className="cr-cv-quiet">{empty}</p>}
      {items.length > 0 && (
        <ul className={board ? 'cr-board-cards' : 'cr-rows'}>
          {items.slice(0, limit).map((t) => <li key={t.id}><Card task={t} board={board} members={members} mySub={mySub} onOpen={onOpen} /></li>)}
        </ul>
      )}
      {items.length > limit && <button type="button" className="cr-more" data-testid={`show-all-${id}`} onClick={onFull}>Show {items.length - limit} more</button>}
    </section>
  );
}

/** One task. The line under the title says what happened to it. */
function Card({ task: t, board, members, mySub, onOpen }: { task: TeamTask; board: boolean; members: Member[]; mySub: string | null; onOpen: (id: string) => void }) {
  const { sev, text } = splitSeverity(t.title);
  const ev = t.doneEvidence;
  const commits = ev?.commits?.length ?? 0;
  const files = ev?.files?.length ?? 0;
  const proof = [
    commits ? plural(commits, 'commit') : '',
    files ? plural(files, 'file') : '',
    !commits && !files && ev?.diff ? 'Change recorded' : '',
  ].filter(Boolean).join(', ');
  const story = t.status === 'closed' ? t.closedReason : t.status === 'done' ? ev?.summary : null;
  return (
    <button
      type="button" className={board ? 'cr-task' : 'cr-row cr-task-row'} data-testid={`task-${t.id}`} onClick={() => onOpen(t.id)}
      draggable={board} onDragStart={(e) => { e.dataTransfer.setData(DRAG, t.id); e.dataTransfer.effectAllowed = 'move'; }}
    >
      <b>{text}</b>
      <span className="cr-task-chips">
        {sev && isOpen(t) && <Chip kind={severityOf(sev).kind} size="sm">{severityOf(sev).label}</Chip>}
        {(t.status === 'closed' || t.status === 'rejected' || t.status === 'blocked') && <Chip kind={TASK_STATUS[t.status].kind} size="sm">{TASK_STATUS[t.status].label}</Chip>}
      </span>
      {story && <span className="cr-task-story">{story}</span>}
      <small>
        {t.projectId && <span>{shortProject(t.projectId)}</span>}
        {proof && <span data-testid={`proof-${t.id}`}>{proof}</span>}
        {t.assigneeSub && <span>{personName(t.assigneeSub, members, mySub)}</span>}
        <span>{since(t.status === 'todo' ? t.createdAt : t.updatedAt)}</span>
      </small>
    </button>
  );
}
