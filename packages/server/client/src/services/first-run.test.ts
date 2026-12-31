import { describe, test, expect } from 'vitest';
import { deriveFirstRun, firstRunDone, firstRunSearchExamples, type FirstRunItem } from './first-run';

const stateOf = (items: FirstRunItem[]) => items.map((i) => `${i.key}:${i.state}`);

describe('deriveFirstRun', () => {
  test('a new account has the 4 items open', () => {
    const items = deriveFirstRun({ devices: [], sessions: 0, tools: [], firstRecallAt: null, projects: [] });
    expect(items).toHaveLength(4);
    expect(stateOf(items)).toEqual(['machine:open', 'sessions:open', 'tools:open', 'search:open']);
    expect(items.map((i) => i.title)).toEqual(['Computer connected', 'Conversations synced', 'AI tools connected', 'First search']);
    expect(firstRunDone(items)).toBe(false);
  });

  test('after a device, a sync, a tool and a search all 4 are done', () => {
    const items = deriveFirstRun({ devices: ['laptop'], sessions: 12, tools: ['claude'], firstRecallAt: 1_700_000_000_000, projects: ['acme/app'] });
    expect(stateOf(items)).toEqual(['machine:done', 'sessions:done', 'tools:done', 'search:done']);
    expect(firstRunDone(items)).toBe(true);
  });

  test('a device alone leaves the other three open', () => {
    const items = deriveFirstRun({ devices: ['laptop', 'desktop'], sessions: 0, tools: [], firstRecallAt: null, projects: [] });
    expect(stateOf(items)).toEqual(['machine:done', 'sessions:open', 'tools:open', 'search:open']);
    expect(items[0].value).toBe('laptop, desktop');
  });

  test('the tool list is de-duplicated', () => {
    const items = deriveFirstRun({ devices: ['laptop'], sessions: 3, tools: ['claude', 'claude', 'pi'], firstRecallAt: null, projects: [] });
    expect(items[2].value).toBe('claude, pi');
  });

  test('every command is a real CLI command, and the search row holds the control', () => {
    const items = deriveFirstRun({ devices: [], sessions: 0, tools: [], firstRecallAt: null, projects: [] });
    expect(items.map((i) => i.command)).toEqual(['npx chat-recall init', 'chat-recall sync', 'npx chat-recall init', null]);
  });
});

describe('firstRunSearchExamples', () => {
  test('returns FTS-friendly keyword examples starting with the account project', () => {
    const qs = firstRunSearchExamples(['acme/app']);
    expect(qs).toEqual(['acme/app', 'error', 'config']);
  });

  test('returns empty when there is no project yet', () => {
    expect(firstRunSearchExamples([])).toEqual([]);
  });

  test('uses only the first project when multiple projects exist and stays FTS-safe', () => {
    const qs = firstRunSearchExamples(['acme/app', 'acme/docs', 'acme/api']);
    expect(qs).toHaveLength(3);
    expect(qs[0]).toBe('acme/app');
    expect(qs).toContain('error');
    expect(qs).toContain('config');
    expect(qs.every((q) => !q.includes('?'))).toBe(true);
  });

  test('formats done/open labels accurately when only sessions and tools are synced', () => {
    const items = deriveFirstRun({ devices: ['laptop'], sessions: 42, tools: ['claude', 'codex'], firstRecallAt: null, projects: ['acme/app'] });
    expect(stateOf(items)).toEqual(['machine:done', 'sessions:done', 'tools:done', 'search:open']);
    expect(items[1].value).toBe('42 synced');
    expect(items[2].value).toBe('claude, codex');
    expect(items[3].command).toBeNull();
  });
});
