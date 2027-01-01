// The words and the order of the Live sessions page.
import { resumeCommandFor } from '@chat-recall/engine/core/resume-command.js';
import { bulletLines, splitSummary } from '@chat-recall/engine/mcp/resume-digest.js';
import type { LiveAsk, LiveSession, SessionMessage } from '../services/api';
import { TOOL_IDS, stripToolPrefix, toolFromSessionId, type ToolId } from '../services/tools';
import { summaryTitle } from './clean';

const plural = (n: number, one: string): string => `${n.toLocaleString()} ${n === 1 ? one : `${one}s`}`;

export const STATE_WORD = {
  working: { label: 'Working', kind: 'ok' },
  idle: { label: 'Idle', kind: 'neutral' },
  ended: { label: 'Ended', kind: 'warn' },
} as const;

export const KIND_WORD: Record<string, { label: string; kind: 'brand' | 'err' | 'info' | 'warn' }> = {
  ask: { label: 'Question', kind: 'brand' },
  blocked: { label: 'Blocked', kind: 'err' },
  report: { label: 'Report', kind: 'info' },
  handoff: { label: 'Handover', kind: 'warn' },
};

/** The process kinds that only OpenCode reports. */
const OPENCODE_KINDS = new Set(['tui', 'serve', 'run']);

/** The id says it for every tool that prefixes its ids; then the process, then the name. */
export function toolOfLive(s: Pick<LiveSession, 'sessionId' | 'processKind' | 'label'>): ToolId {
  const byId = toolFromSessionId(s.sessionId);
  if (byId !== 'claude') return byId;
  if (s.processKind && OPENCODE_KINDS.has(s.processKind)) return 'opencode';
  if (s.processKind?.startsWith('claude')) return 'claude';
  const words = (s.label ?? '').toLowerCase().split(/[^a-z]+/);
  return TOOL_IDS.find((id) => words.includes(id)) ?? 'claude';
}

export const nameOf = (s: Pick<LiveSession, 'label' | 'sessionId'>): string => s.label || stripToolPrefix(s.sessionId).slice(0, 8);

/** The line that opens a session from any folder. Most tools find a session only from its own folder. */
export function openLine(s: Pick<LiveSession, 'sessionId' | 'cwd'>): string | null {
  const resume = resumeCommandFor(s.sessionId);
  if (!resume || !s.cwd) return resume;
  return `cd '${s.cwd.replace(/'/g, `'\\''`)}' && ${resume}`;
}

const seen = (s: LiveSession): number => s.lastSeen ?? s.updatedAt;
const RANK = { working: 0, idle: 1, ended: 2 } as const;

/** Working first, then unread messages, then the last seen. A child follows its parent. */
export function orderLive(sessions: LiveSession[]): Array<{ session: LiveSession; child: boolean }> {
  const sorted = [...sessions].sort((a, b) =>
    RANK[a.state] - RANK[b.state] || b.unread - a.unread || seen(b) - seen(a) || a.sessionId.localeCompare(b.sessionId));
  const here = new Set(sorted.map((s) => s.sessionId));
  const out: Array<{ session: LiveSession; child: boolean }> = [];
  const done = new Set<string>();
  const add = (session: LiveSession, child: boolean) => {
    if (done.has(session.sessionId)) return;
    done.add(session.sessionId);
    out.push({ session, child });
    for (const s of sorted) if (s.parentSession === session.sessionId) add(s, true);
  };
  for (const s of sorted) if (!s.parentSession || !here.has(s.parentSession)) add(s, false);
  for (const s of sorted) add(s, false); // two sessions that name each other as the parent
  return out;
}

export interface OpenQuestion { ask: LiveAsk; from: string; to: string; toId: string }

/** Each question without an answer, oldest first. */
export function openQuestions(sessions: LiveSession[]): OpenQuestion[] {
  const out = new Map<string, OpenQuestion>();
  const other = (a: LiveAsk) => nameOf({ label: a.label, sessionId: a.session });
  for (const s of sessions) {
    for (const a of s.waitingFor ?? []) out.set(a.id, { ask: a, from: nameOf(s), to: other(a), toId: a.session });
    for (const a of s.owes ?? []) out.set(a.id, { ask: a, from: other(a), to: nameOf(s), toId: s.sessionId });
  }
  return [...out.values()].sort((a, b) => a.ask.createdAt - b.ask.createdAt);
}

/** The project page of a session: the tree holds `git:host/owner/repo`, a session reports `owner/repo`. */
export function projectIdOf(project: string | null, ids: string[]): string | null {
  if (!project) return null;
  return ids.find((id) => id === project || id.endsWith(`/${project}`) || id.endsWith(`:${project}`)) ?? null;
}

/** The server sends the newest first; people read a thread from its start. */
export const oldestFirst = (messages: SessionMessage[]): SessionMessage[] => [...messages].reverse();

/** True when a session is of the project of the filter: the same name, or an id that ends with the name. */
export const inProject = (project: string | null, filter: string): boolean =>
  !filter || (!!project && (project === filter || filter.endsWith(`/${project}`) || filter.endsWith(`:${project}`)));

/** `git:github.com/acme/app` as `acme/app`; a folder keeps its path. */
export const projectLabel = (id: string): string => id.replace(/^git:[^/]+\//, '').replace(/^(path|ws):/, '');

export const endedAt = (s: LiveSession): number => s.stoppedAt ?? s.updatedAt;

export interface Ending { title: string; left: string[]; done: string[]; reason: string | null; files: number; added: number; removed: number; commits: number; result: string | null }

const NOTHING = /^(none|nothing|n\/a|no (remaining|open|outstanding|further|next)|not applicable)\b/i;

/** What an ended session was for, what it did, and what it left open. */
export function endingOf(s: LiveSession): Ending {
  const h = s.history;
  const parts = splitSummary(h?.summary ?? '');
  const o = h?.outcome;
  const task = s.cards?.[0]?.title;
  const title = h?.userTitle || h?.toolTitle || summaryTitle(h?.summary, 140) || h?.firstPrompt || task || s.doing || nameOf(s);
  return {
    title: title.replace(/\s+/g, ' ').trim().slice(0, 140),
    left: bulletLines(parts.remaining, 6, 260).filter((l) => !NOTHING.test(l)),
    done: bulletLines(parts.done, 6, 260),
    reason: s.stoppedAt ? 'Stopped by a reboot' : o?.status === 'interrupted' ? 'You stopped it'
      : s.owes?.length ? 'Owes an answer' : s.cards?.length ? 'Task still open' : null,
    files: o?.files ?? 0, added: o?.linesAdded ?? 0, removed: o?.linesRemoved ?? 0, commits: o?.commits ?? 0,
    result: o?.commits ? plural(o.commits, 'commit') : o?.files ? 'No commit found' : null,
  };
}

export interface EndedRow { session: LiveSession; ending: Ending; runs: number }
export interface EndedGroup { label: string; rows: EndedRow[] }

const DAY = 86_400_000;
const PICK_UP_DAYS = 7;

function dayLabel(at: number, now: number): string {
  const start = (ms: number) => new Date(ms).setHours(0, 0, 0, 0);
  const days = Math.round((start(now) - start(at)) / DAY);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return new Date(at).toLocaleDateString(undefined, days < 7 ? { weekday: 'long' } : { day: 'numeric', month: 'long', year: days > 300 ? 'numeric' : undefined });
}

/** The sessions that stopped in the middle first, then the rest by day. Equal titles of a project on one day are one row. */
export function groupEnded(sessions: LiveSession[], now = Date.now()): EndedGroup[] {
  const groups = new Map<string, EndedRow[]>([['Stopped in the middle', []]]);
  const same = new Map<string, EndedRow>();
  for (const session of [...sessions].sort((a, b) => endedAt(b) - endedAt(a))) {
    const ending = endingOf(session);
    const at = endedAt(session);
    const label = ending.reason && now - at < PICK_UP_DAYS * DAY ? 'Stopped in the middle' : dayLabel(at, now);
    const key = `${label}\n${session.project}\n${ending.title}`;
    const first = same.get(key);
    if (first) { first.runs += 1; continue; }
    const row = { session, ending, runs: 1 };
    same.set(key, row);
    groups.set(label, [...(groups.get(label) ?? []), row]);
  }
  return [...groups].filter(([, rows]) => rows.length > 0).map(([label, rows]) => ({ label, rows }));
}
