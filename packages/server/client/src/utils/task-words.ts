/** The words, the order and the requests of the task board. */
import type { TeamTask, TeamTaskStatus } from '../services/api';

type ChipKind = 'neutral' | 'ok' | 'warn' | 'err' | 'info';

export const TASK_STATUS: Record<TeamTaskStatus, { label: string; kind: ChipKind }> = {
  todo: { label: 'To do', kind: 'neutral' },
  in_progress: { label: 'In progress', kind: 'info' },
  blocked: { label: 'Blocked', kind: 'warn' },
  done: { label: 'Done', kind: 'ok' },
  closed: { label: 'Closed', kind: 'neutral' },
  rejected: { label: 'Rejected', kind: 'neutral' },
};

/** What a person can set. "In progress" and "Done" need the session that does the work. */
export const HUMAN_STATUSES: readonly TeamTaskStatus[] = ['todo', 'closed', 'rejected'];

export type ColumnId = 'todo' | 'in_progress' | 'done' | 'cancelled';
export const TASK_COLUMNS: Array<{ id: ColumnId; label: string; has: readonly TeamTaskStatus[]; empty: string }> = [
  { id: 'todo', label: 'To do', has: ['todo', 'blocked'], empty: 'Nothing to do.' },
  { id: 'in_progress', label: 'In progress', has: ['in_progress'], empty: 'A task moves here when your AI starts it.' },
  { id: 'done', label: 'Done', has: ['done'], empty: 'A task moves here when your AI finishes it and shows the change.' },
  { id: 'cancelled', label: 'Cancelled', has: ['closed', 'rejected'], empty: 'Closed and rejected tasks show here.' },
];
export const isOpen = (t: Pick<TeamTask, 'status'>): boolean => t.status === 'todo' || t.status === 'blocked' || t.status === 'in_progress';

const RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/** A task from a finding keeps its severity as a `[critical] ` prefix of the title. */
export function splitSeverity(title: string): { sev: string | null; text: string } {
  const m = /^\[(critical|high|medium|low)\]\s*/i.exec(title);
  return m ? { sev: m[1].toLowerCase(), text: title.slice(m[0].length) } : { sev: null, text: title };
}

/** Work to do reads by severity. The other columns read by date. */
export function sortTasks(tasks: TeamTask[], column: ColumnId): TeamTask[] {
  const rank = (t: TeamTask) => RANK[splitSeverity(t.title).sev ?? ''] ?? 2;
  return [...tasks].sort((a, b) => (column === 'todo' ? rank(a) - rank(b) : 0) || b.updatedAt - a.updatedAt);
}

export interface TaskFilter { text: string; project: string; severity: string; who: string }

/** A task with no project can belong to each one, so a project filter keeps it. */
export function filterTasks(tasks: TeamTask[], f: TaskFilter, mySub: string | null): TeamTask[] {
  const text = f.text.trim().toLowerCase();
  const project = f.project.toLowerCase();
  const sub = f.who === 'me' ? mySub : f.who;
  return tasks.filter((t) => (
    (!text || `${t.title} ${t.description} ${t.id}`.toLowerCase().includes(text))
    && (!project || !t.projectId || t.projectId.toLowerCase().includes(project))
    && (!f.severity || splitSeverity(t.title).sev === f.severity)
    && (!f.who || (f.who === 'none' ? !t.assigneeSub : t.assigneeSub === sub))
  ));
}

/** The address of a commit, for the hosts whose addresses are known. */
export function commitUrl(projectId: string, sha: string): string | null {
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) return null;
  const m = /^git:(github\.com|gitlab\.com)\/([\w.-]+(?:\/[\w.-]+)+)$/.exec(projectId);
  if (!m) return null;
  return `https://${m[1]}/${m[2]}${m[1] === 'gitlab.com' ? '/-' : ''}/commit/${sha}`;
}

interface Run { created?: number; closed?: number; reopened?: number; repointed?: number; backfilled?: number; deduped?: number }

/** What a run did. An empty text means that it changed nothing. */
export function describeRun(r: Run): string {
  return [
    r.created ? `${r.created} added` : '',
    r.closed ? `${r.closed} closed` : '',
    r.reopened ? `${r.reopened} opened again` : '',
    (r.repointed || r.backfilled) ? `${(r.repointed ?? 0) + (r.backfilled ?? 0)} updated` : '',
    r.deduped ? `${r.deduped} ${r.deduped === 1 ? 'duplicate' : 'duplicates'} merged` : '',
  ].filter(Boolean).join(', ');
}

const CLAIM = 'Before you start a task, call recall_task_update with status in_progress and your session id as linked_session_id. When the fix works, call it with status done, the diff and the commits.';

export const WORK_MODES = [
  { value: 'fix', label: 'Fix them', text: `Fix each task and run its tests. ${CLAIM}` },
  { value: 'pr', label: 'Open pull requests', text: `Fix each task on its own branch, run its tests and open a pull request. Do not merge. ${CLAIM}` },
  { value: 'report', label: 'Only report', text: 'Do not change any file. Read the code that each task names. Say if the problem is real, how you would fix it and what the fix can break. Add your answer to the task with recall_task_comment.' },
] as const;
export type WorkMode = typeof WORK_MODES[number]['value'];

const modeText = (mode: WorkMode): string => (WORK_MODES.find((m) => m.value === mode) ?? WORK_MODES[0]).text;

/** One request for a list of tasks. */
export function tasksPrompt(tasks: TeamTask[], mode: WorkMode): string {
  return [
    `Work on ${tasks.length === 1 ? 'this task' : `these ${tasks.length} tasks`} from the chat-recall board, in this order:`,
    ...tasks.map((t) => `- ${t.id}: ${t.title}${t.projectId ? ` (${t.projectId})` : ''}`),
    '',
    'Call recall_tasks with detail: true to read what each one asks for.',
    modeText(mode),
  ].join('\n');
}

/** One request for one task, with its full text. */
export function taskPrompt(t: TeamTask, mode: WorkMode): string {
  return [
    `Work on task ${t.id} from the chat-recall board: ${t.title}`,
    ...(t.projectId ? [`Project: ${t.projectId}`] : []),
    ...(t.description ? ['', t.description] : []),
    '',
    modeText(mode),
  ].join('\n');
}
