import { describe, expect, it } from 'vitest';
import type { SyncIntentRow, ToolkitMatrix } from '../services/api';
import { addRequest, cellState, describeChange, itemsOf, matrixFromRows, missingOn, toolsInUse } from './toolkit-words';

const NOW = 1_800_000_000_000;
const m = {
  skill: { notes: { 'laptop:claude': 'a', 'laptop:codex': 'b' }, review: { 'laptop:claude': 'c' } },
  mcp: { db: { 'laptop:cursor': 'd', 'desktop:claude': 'e' } }, command: {}, agent: {}, instructions: {},
  devices: ['laptop', 'desktop'], supportedTargets: { skill: ['claude', 'codex', 'cursor'] },
} as unknown as ToolkitMatrix;
const row = (more: Partial<SyncIntentRow>): SyncIntentRow => ({
  id: 'i', device_id: 'laptop', kind: 'copy', artifact_type: 'skill', name: 'review', from_tool: 'claude', to_tool: 'codex',
  status: 'pending', result: null, created_at: NOW, updated_at: NOW, ...more,
});
const state = (i: SyncIntentRow[], name = 'review', tool = 'codex', device = 'laptop') => cellState(m.skill[name], i, 'skill', name, device, tool, NOW);

describe('what each tool has', () => {
  it('gives a column only to a tool that holds something', () => {
    expect(toolsInUse(m)).toEqual(['claude', 'codex', 'cursor']);
    expect(toolsInUse(m, 'desktop')).toEqual(['claude']);
  });
  it('counts the tools that miss a thing, and the things that a computer misses', () => {
    expect(itemsOf(m, 'skill', 'laptop', ['claude', 'codex']).map((i) => [i.name, i.missing])).toEqual([['notes', 0], ['review', 1]]);
    expect(missingOn(m, 'desktop')).toBe(2);
    expect(missingOn(m, 'laptop')).toBe(0);
  });
  it('shows a request from the press to the next sync', () => {
    expect(state([])).toEqual({ is: 'absent' });
    expect(state([row({})])).toEqual({ is: 'adding' });
    expect(state([row({ status: 'done' })])).toEqual({ is: 'adding' });
    expect(state([row({ status: 'error', result: '{"error":"read-only"}' })])).toEqual({ is: 'failed', why: 'read-only' });
    expect(state([row({ kind: 'remove', to_tool: 'claude' })], 'review', 'claude')).toEqual({ is: 'removing' });
    expect(state([row({ device_id: 'desktop' })])).toEqual({ is: 'absent' });
  });
  it('copies on the same computer, and installs from the account when no tool there has it', () => {
    expect(addRequest(m, 'skill', 'review', 'laptop', 'codex')).toMatchObject({ kind: 'copy', fromTool: 'claude', toTool: 'codex', deviceId: 'laptop' });
    expect(addRequest(m, 'skill', 'review', 'desktop', 'claude')).toEqual({ kind: 'pull', types: ['skill'], name: 'review', tools: ['claude'], deviceId: 'desktop' });
  });
  it('builds the same table from the rows', () => {
    const own = matrixFromRows('skill', [{ tool: 'codex', name: 'notes', description: '', path: '/p', command: '', allowed: [], device: 'laptop' }]);
    expect(own.skill).toEqual({ notes: { 'laptop:codex': '/p' } });
  });
  it('says what a computer did, with the settings that it still needs', () => {
    expect(describeChange(row({}))).toMatchObject({ title: 'Add review to Codex on laptop', state: 'waiting' });
    expect(describeChange(row({ kind: 'pull', artifact_type: null, name: null, status: 'done', result: '{"installed":2,"failed":[],"skipped":["a"],"needsEnv":["DB_URL"]}' })).note)
      .toBe('2 added, 1 left out. Set DB_URL on that computer.');
  });
});
