import { describe, expect, test } from 'vitest';
import type { LiveSession } from '../services/api';
import { endingOf, groupEnded, inProject, openQuestions, orderLive, projectIdOf, toolOfLive, openLine } from './live-words';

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

describe('ended sessions', () => {
  const NOW = new Date(2027, 0, 8, 15).getTime();
  const HOUR = 3_600_000;
  const ended = (id: string, hoursAgo: number, title: string, status: 'shipped' | 'interrupted' = 'shipped', summary = '') => s(id, {
    state: 'ended', project: 'acme/app', updatedAt: NOW - hoursAgo * HOUR,
    history: { sessionId: id, projectPath: '', created: '', modified: '', filePath: '', toolTitle: title, summary, outcome: { status, files: 1, linesAdded: 2, linesRemoved: 0, commits: 0 } },
  });
  test('a session that stopped in the middle comes first, then the days, and equal runs are one row', () => {
    const groups = groupEnded([ended('a', 1, 'Nightly check'), ended('b', 2, 'Nightly check'), ended('c', 24, 'Other work'), ended('d', 30, 'Retries', 'interrupted')], NOW);
    expect(groups.map((g) => [g.label, g.rows.map((r) => `${r.session.sessionId} ${r.runs}`)])).toEqual([
      ['Stopped in the middle', ['d 1']], ['Today', ['a 2']], ['Yesterday', ['c 1']],
    ]);
  });
  test('an interruption of last month stays with its day', () => {
    expect(groupEnded([ended('a', 24 * 20, 'Old', 'interrupted')], NOW).map((g) => g.label)).not.toContain('Stopped in the middle');
  });
  test('the summary gives the open work, and "None" is no open work', () => {
    const text = (left: string) => `**Request:**\n- Add retries\n\n**What was done:**\n- Added 6 tests\n\n**Remaining/Not done:**\n- ${left}`;
    expect(endingOf(ended('a', 1, 'T', 'shipped', text('The README')))).toMatchObject({ left: ['The README'], done: ['Added 6 tests'] });
    expect(endingOf(ended('a', 1, 'T', 'shipped', text('None.'))).left).toEqual([]);
  });
  test('a session with no stored conversation keeps its own words', () => {
    expect(endingOf(s('abcdefgh-1', { state: 'ended', doing: 'Writes the page' })).title).toBe('Writes the page');
  });
  test('the project filter takes the name and the id', () => {
    expect([inProject('acme/app', 'git:github.com/acme/app'), inProject('acme/app', 'acme/app'), inProject('app', 'git:github.com/acme/my-app'), inProject(null, 'acme/app'), inProject(null, '')]).toEqual([true, true, false, false, true]);
  });
});
