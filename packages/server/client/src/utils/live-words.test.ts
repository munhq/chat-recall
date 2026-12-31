import { describe, expect, test } from 'vitest';
import type { LiveSession } from '../services/api';
import { openQuestions, orderLive, projectIdOf, toolOfLive, openLine } from './live-words';

const s = (sessionId: string, more: Partial<LiveSession> = {}): LiveSession => ({
  sessionId, label: null, parentSession: null, cwd: null, doing: null, state: 'working', lastEvent: null, project: null,
  processKind: null, pid: null, startedAt: 1, updatedAt: 1, lastSeen: 1, unread: 0, ...more,
});
const names = (rows: LiveSession[]) => orderLive(rows).map((r) => `${r.child ? '>' : ''}${r.session.sessionId}`);

describe('live sessions', () => {
  test('a child follows its parent, and working sessions come first', () => {
    expect(names([s('idle', { state: 'idle' }), s('child', { parentSession: 'parent', state: 'idle' }), s('parent')])).toEqual(['parent', '>child', 'idle']);
  });
  test('a child whose parent is not in the list stays in it', () => {
    expect(names([s('child', { parentSession: 'gone' })])).toEqual(['child']);
  });
  test('two sessions that name each other as the parent both show', () => {
    expect(names([s('a', { parentSession: 'b' }), s('b', { parentSession: 'a' })])).toEqual(['a', '>b']);
  });
  test('the tool comes from the id, the process, then the name', () => {
    expect(toolOfLive(s('codex_1'))).toBe('codex');
    expect(toolOfLive(s('x', { processKind: 'tui' }))).toBe('opencode');
    expect(toolOfLive(s('x', { processKind: 'claude-bg', label: 'port-codex-tests' }))).toBe('claude');
    expect(toolOfLive(s('x', { label: 'api-codex' }))).toBe('codex');
    expect(toolOfLive(s('x', { label: 'api-pipeline' }))).toBe('claude');
  });
  test('a question that both ends list shows once, with its direction', () => {
    const ask = { id: 'm', kind: 'ask', topic: null, createdAt: 5 };
    const rows = [s('a', { label: 'docs', waitingFor: [{ ...ask, session: 'b', label: 'api' }] }), s('b', { label: 'api', owes: [{ ...ask, session: 'a', label: 'docs' }] })];
    expect(openQuestions(rows).map((q) => `${q.from}>${q.to}`)).toEqual(['docs>api']);
  });
  test('a repository name finds its project page', () => {
    expect(projectIdOf('acme/app', ['git:github.com/other/acme-app', 'git:github.com/acme/app'])).toBe('git:github.com/acme/app');
    expect(projectIdOf('app', [])).toBeNull();
  });
});

test('the command of a stopped session goes to its folder first', () => {
  expect(openLine({ sessionId: 'abc', cwd: "/home/user/code/it's here" })).toBe("cd '/home/user/code/it'\\''s here' && claude --resume abc");
  expect(openLine({ sessionId: 'abc', cwd: null })).toBe('claude --resume abc');
});
