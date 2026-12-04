import { describe, test, expect } from 'vitest';
import { deriveFirstRun, firstRunDone, firstRunSearchExamples, type FirstRunItem } from './first-run';

const stateOf = (items: FirstRunItem[]) => items.map((i) => `${i.key}:${i.state}`);

describe('deriveFirstRun', () => {
  test('a new account has the 4 items open', () => {
    const items = deriveFirstRun({ devices: [], sessions: 0, tools: [], firstRecallAt: null, projects: [] });
    expect(items).toHaveLength(4);
    expect(stateOf(items)).toEqual(['machine:open', 'sessions:open', 'tools:open', 'search:open']);
    expect(items.map((i) => i.title)).toEqual(['Machine connected', 'Sessions synced', 'AI tools connected', 'First search']);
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
    expect(items.map((i) => i.command)).toEqual(['npx chat-recall init', 'chat-recall sync', 'chat-recall init', null]);
  });
});

describe('firstRunSearchExamples', () => {
  test('three queries that name the account own project', () => {
    const qs = firstRunSearchExamples(['acme/app']);
    expect(qs).toHaveLength(3);
    for (const q of qs) expect(q).toContain('acme/app');
    expect(qs[0]).toMatch(/decide/);
  });

  test('falls back when there is no project yet', () => {
    const qs = firstRunSearchExamples([]);
    expect(qs).toHaveLength(3);
    for (const q of qs) expect(q).toContain('this project');
  });
});
