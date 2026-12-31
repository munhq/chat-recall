// The words and the order of the Live sessions page.
import { resumeCommandFor } from '@chat-recall/engine/core/resume-command.js';
import type { LiveAsk, LiveSession, SessionMessage } from '../services/api';
import { TOOL_IDS, stripToolPrefix, toolFromSessionId, type ToolId } from '../services/tools';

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
