import { describe, expect, test } from 'vitest';
import { SYNC_KINDS } from '@chat-recall/engine/core/sync-kinds.js';
import type { ReportedSource, TenantSyncConfig } from '../services/api';
import { DATA_KINDS, deletionsOf, foldersByComputer, projectsOf, sameRules } from './settings-words';

const rules = (more: Partial<TenantSyncConfig> = {}): TenantSyncConfig => ({ excludeTools: [], excludeProjects: [], excludeSources: [], approveSources: [], excludeKinds: [], ...more });

describe('settings', () => {
  test('the page offers each kind that the server accepts', () => {
    expect(DATA_KINDS.map((k) => k.id)).toEqual([...SYNC_KINDS]);
  });
  test('the order of the rules is not a change', () => {
    expect(sameRules(rules({ excludeTools: ['codex', 'pi'] }), rules({ excludeTools: ['pi', 'codex'] }))).toBe(true);
    expect(sameRules(rules(), rules({ excludeKinds: ['code'] }))).toBe(false);
  });
  test('folders are grouped by computer, the largest first', () => {
    const s = (device: string, path: string, sessions: number) => ({ device, path, sessions }) as ReportedSource;
    expect(foldersByComputer([s('b', '/x', 1), s('a', '/small', 2), s('a', '/big', 9)]).map((c) => [c.name, c.folders.map((f) => f.path)])).toEqual([['a', ['/big', '/small']], ['b', ['/x']]]);
  });
  test('a hashed path is not offered as a rule, because no computer can match it', () => {
    const node = (fullPath: string, projectPath: string) => ({ fullPath, count: 1, children: [], projectPath });
    expect(projectsOf([node('git:b', '[path:abc]'), node('git:a', '/home/user/a')]).map((p) => p.path)).toEqual(['/home/user/a', undefined]);
  });
  test('conversations deleted together are one deletion', () => {
    const t = (session_id: string, deleted_at: number) => ({ session_id, deleted_at });
    expect(deletionsOf([t('a', 1_000), t('b', 40_000), t('c', 9_000_000)])).toEqual([{ at: 9_000_000, ids: ['c'] }, { at: 40_000, ids: ['b', 'a'] }]);
  });
});
