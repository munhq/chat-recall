/** What `init` shows before the sign-in: the sessions near their deletion date, and one local search. */
import { describe, test, expect } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupDays, expiringLines, expiringSessions, searchLines, searchLocal, type LocalSession } from './local-preview.js';

const DAY = 24 * 3600_000;
const NOW = Date.parse('2027-01-01T12:00:00Z');

function profile(settings?: string): (id: string, ageDays: number) => LocalSession {
  const home = mkdtempSync(join(tmpdir(), 'cr-local-preview-'));
  mkdirSync(join(home, 'projects', 'p'), { recursive: true });
  if (settings !== undefined) writeFileSync(join(home, 'settings.json'), settings);
  return (id, ageDays) => ({
    toolId: 'claude', rawId: id, projectPath: '/home/user/code/example',
    fullPath: join(home, 'projects', 'p', `${id}.jsonl`), mtime: NOW - ageDays * DAY,
  });
}

describe('expiringSessions', () => {
  test('30 days by default, the nearest date first, and only the next 7 days', () => {
    const s = profile();
    const list = expiringSessions([s('new', 2), s('soon', 25), s('due', 31), s('next', 29), s('later', 20)], NOW);
    expect(list.map((x) => [x.rawId, x.daysLeft])).toEqual([['due', 0], ['next', 1], ['soon', 5]]);
  });

  test('the setting of each profile decides its own sessions', () => {
    const long = profile('{"cleanupPeriodDays": 365}');
    const short = profile('{"cleanupPeriodDays": 10}');
    expect(expiringSessions([long('a', 29), short('b', 8)], NOW).map((x) => x.rawId)).toEqual(['b']);
  });

  test('settings that do not parse give no claim', () => {
    const s = profile('{ not json');
    expect(cleanupDays(s('a', 1).fullPath!)).toBeNull();
    expect(expiringSessions([s('a', 29)], NOW)).toEqual([]);
  });

  test('another tool and a subagent file are left out', () => {
    const s = profile();
    expect(expiringSessions([{ ...s('a', 29), toolId: 'codex' }, s('agent-1', 29)], NOW)).toEqual([]);
  });
});

test('the lines carry title, project and date, and count the rest', () => {
  const s = profile();
  const list = expiringSessions([1, 2, 3, 4, 5, 6].map((i) => s(`s${i}`, 29)), NOW);
  const lines = expiringLines(list, (id) => (id === 's1' ? 'Fix the\u001b[31m login' : ''));
  expect(lines[0]).toBe('Claude Code can delete 6 sessions from this machine in the next 7 days:');
  expect(lines[1]).toContain('Fix the [31m login  (example, 3 Dec)');
  expect(lines[2]).toContain('Untitled session');
  expect(lines.at(-1)).toBe('  and 1 more');
  expect(expiringLines([], () => '')).toEqual([]);
});

describe('searchLocal', () => {
  const session = (id: string, mtime: number): LocalSession => ({ toolId: 'codex', rawId: id, projectPath: '/home/user/code/example', mtime });
  const texts: Record<string, string> = { old: 'Postgres for the checkout service', new: 'The checkout uses Postgres, key SECRET1', other: 'nothing' };
  const readEvents = (s: LocalSession) => [{ kind: 'tool_use', text: 'checkout postgres' }, { kind: 'user', text: texts[s.rawId] }];
  const redact = (t: string) => t.replace('SECRET1', '[removed]');

  test('every word must be in one message, the newest first, with secrets removed', () => {
    const r = searchLocal('checkout postgres', [session('old', 1), session('new', 3), session('other', 2)], { readEvents, redact });
    expect(r).toMatchObject({ read: 3, complete: true });
    expect(r.matches.map((m) => m.snippet)).toEqual(['The checkout uses Postgres, key [removed]', 'Postgres for the checkout service']);
  });

  test('a search that ends at the budget says how many sessions it read', () => {
    let t = 0;
    const r = searchLocal('absent', [session('old', 1), session('new', 2)], { readEvents, redact, budgetMs: 2, now: () => t++ });
    expect(r).toMatchObject({ read: 1, complete: false });
    expect(searchLines('absent', r)).toEqual(['No match for "absent" in the first 1 session searched.']);
  });

  test('a session that cannot be read does not stop the search', () => {
    const r = searchLocal('nothing', [session('old', 2), session('other', 1)], {
      redact, readEvents: (s) => { if (s.rawId === 'old') throw new Error('broken'); return readEvents(s); },
    });
    expect(r.matches).toHaveLength(1);
  });

  test('a transcript is parsed only when one of its lines holds every word', () => {
    const dir = mkdtempSync(join(tmpdir(), 'preview-scan-'));
    const file = (name: string, lines: string[]) => { const f = join(dir, `${name}.jsonl`); writeFileSync(f, lines.join('\n')); return f; };
    const sessions = [
      { ...session('both', 3), fullPath: file('both', ['{"t":"x"}', '{"t":"The Checkout uses postgres"}']) },
      { ...session('apart', 2), fullPath: file('apart', ['{"t":"checkout"}', '{"t":"postgres"}']) },
      { ...session('none', 1), fullPath: file('none', ['{"t":"other"}']) },
    ];
    const parsed: string[] = [];
    const read = (s: LocalSession) => { parsed.push(s.rawId); return [{ kind: 'user', text: 'The Checkout uses postgres' }]; };
    const r = searchLocal('checkout postgres', sessions, { redact, readEvents: read });
    expect(parsed).toEqual(['both']);
    expect(r).toMatchObject({ read: 3, complete: true });
    expect(r.matches).toHaveLength(1);

    const given: string[] = [];
    searchLocal('checkout postgres', sessions, { redact, readEvents: read, readText: (_s, lines) => { given.push(lines); return []; } });
    expect(given).toEqual(['{"t":"The Checkout uses postgres"}']);

    parsed.length = 0;
    searchLocal('café', sessions, { redact, readEvents: read });
    expect(parsed).toEqual(['both', 'apart', 'none']);
  });
});
