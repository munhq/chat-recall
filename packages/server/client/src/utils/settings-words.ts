import type { ReportedSource, TenantSyncConfig, Tombstone } from '../services/api';
import { TOOL_MAP, type ToolId } from '../services/tools';

/** The kinds that `excludeKinds` accepts (engine core/sync-kinds.ts). */
export const DATA_KINDS: Array<{ id: string; label: string; one: string; note?: string }> = [
  { id: 'plan', label: 'Plans', one: 'plan' },
  { id: 'task', label: 'Task lists of the AI tools', one: 'task' },
  { id: 'claude_md', label: 'Instruction files, such as CLAUDE.md', one: 'section' },
  { id: 'history', label: 'Prompt history', one: 'prompt' },
  { id: 'paste', label: 'Pasted text', one: 'text' },
  { id: 'diary', label: 'Agent notes', one: 'note' },
  { id: 'code', label: 'Code scan of your projects', one: 'project', note: 'Finds problems in the code. The code itself stays on the computer.' },
];

export const toolLabel = (id: string): string => TOOL_MAP[id as ToolId]?.label ?? id;

export function foldersByComputer(sources: ReportedSource[]): Array<{ name: string; folders: ReportedSource[] }> {
  const out = new Map<string, ReportedSource[]>();
  for (const s of sources) out.set(s.device ?? '', [...(out.get(s.device ?? '') ?? []), s]);
  return [...out].map(([name, folders]) => ({ name, folders: folders.sort((a, b) => b.sessions - a.sessions || a.path.localeCompare(b.path)) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

interface TreeNode { fullPath: string; count: number; children: TreeNode[]; projectPath?: string; workspace?: boolean }

/** Each project with conversations. `path` is empty when the server holds only a hash of it. */
export function projectsOf(tree: TreeNode[]): Array<{ id: string; path?: string; count: number }> {
  const out = new Map<string, { id: string; path?: string; count: number }>();
  const walk = (nodes: TreeNode[]) => {
    for (const n of nodes) {
      if (!n.workspace && n.count > 0 && !out.has(n.fullPath)) {
        out.set(n.fullPath, { id: n.fullPath, count: n.count, path: n.projectPath && /^(\/|~|[A-Za-z]:\\)/.test(n.projectPath) ? n.projectPath : undefined });
      }
      walk(n.children);
    }
  };
  walk(tree);
  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

const KEYS = ['excludeTools', 'excludeProjects', 'excludeSources', 'approveSources', 'excludeKinds'] as const;
/** The same rules, in any order. */
export const sameRules = (a: TenantSyncConfig, b: TenantSyncConfig): boolean =>
  KEYS.every((k) => a[k].length === b[k].length && a[k].every((v) => b[k].includes(v)));

const MINUTE = 60_000;
/** One deletion can hold hundreds of conversations: rows within one minute of the next are one deletion. */
export function deletionsOf(rows: Tombstone[]): Array<{ at: number; ids: string[] }> {
  const out: Array<{ at: number; last: number; ids: string[] }> = [];
  for (const r of [...rows].sort((a, b) => b.deleted_at - a.deleted_at)) {
    const g = out[out.length - 1];
    if (g && g.last - r.deleted_at < MINUTE) { g.ids.push(r.session_id); g.last = r.deleted_at; }
    else out.push({ at: r.deleted_at, last: r.deleted_at, ids: [r.session_id] });
  }
  return out.map(({ at, ids }) => ({ at, ids }));
}
