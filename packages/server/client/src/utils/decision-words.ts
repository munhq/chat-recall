/** The words of the decisions page, and the places that a decision can apply to. */
import type { Decision } from '../services/api';
import { shortProject } from './code-words';

const AREAS: Record<string, { label: string; question: string }> = {
  auth: { label: 'Sign-in', question: 'How do people sign in?' },
  database: { label: 'Database', question: 'Where is the data stored?' },
  payments: { label: 'Payments', question: 'How do people pay?' },
  api: { label: 'API', question: 'How do the parts talk to each other?' },
  frontend: { label: 'Frontend', question: 'What is the frontend built with?' },
  deploy: { label: 'Deployment', question: 'How does a change reach production?' },
  testing: { label: 'Tests', question: 'What must have a test, and with which tool?' },
  observability: { label: 'Monitoring', question: 'How do you see that something fails?' },
  security: { label: 'Security', question: 'How are secrets and access handled?' },
  pricing: { label: 'Pricing', question: 'What does it cost?' },
  licensing: { label: 'License', question: 'Under which license is it published?' },
  positioning: { label: 'Positioning', question: 'Who is it for, and what do you say first?' },
};
export function areaLabel(area: string): string {
  const words = area.replace(/[_-]/g, ' ');
  return AREAS[area]?.label ?? words.charAt(0).toUpperCase() + words.slice(1);
}
export const areaQuestion = (area: string): string => AREAS[area]?.question ?? 'What did you choose?';

/** Where a decision applies. An empty id is every project. */
export interface Place { id: string; label: string; kind: 'all' | 'folder' | 'project' }
export const EVERYWHERE: Place = { id: '', label: 'Every project', kind: 'all' };

/** The request body names the place in one of three ways. */
export const placeArgs = (p: Place): { project?: string; workspace?: string; scope: 'account' | 'workspace' | 'project' } => (
  p.kind === 'project' ? { project: p.id, scope: 'project' }
    : p.kind === 'folder' ? { workspace: p.id.replace(/^ws:/, ''), scope: 'workspace' }
      : { scope: 'account' });

const NOT_A_GROUP = new Set(['home', 'Users', 'tmp', 'var', 'mnt', 'opt']);
/** The folder that holds a repository. The server uses the same rule (`workspaceFromPath`). */
export function folderOf(path: string | null | undefined): string | null {
  let p = (path ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!p.startsWith('/')) return null;
  p = p.replace(/(\/\.[^/]+\/worktrees\/[^/]+)+$/, '');
  const parts = p.split('/').filter(Boolean);
  const group = parts[parts.length - 2];
  if (!group || NOT_A_GROUP.has(group)) return null;
  return parts.length === 3 && (parts[0] === 'home' || parts[0] === 'Users') ? null : group;
}

interface TreeNode { name: string; fullPath: string; count: number; workspace?: boolean; projectPath?: string; children: TreeNode[] }
/** Every project first, then the folders with two or more projects, then the projects. */
export function placesOf(tree: TreeNode[]): Place[] {
  const projects = new Map<string, Place>();
  const folders = new Map<string, number>();
  const walk = (nodes: TreeNode[]) => {
    for (const n of nodes) {
      if (!n.workspace && n.count > 0 && !/^(ws|untracked):/.test(n.fullPath) && !projects.has(n.fullPath)) {
        projects.set(n.fullPath, { id: n.fullPath, label: shortProject(n.name), kind: 'project' });
        const folder = folderOf(n.projectPath);
        if (folder) folders.set(folder, (folders.get(folder) ?? 0) + 1);
      }
      walk(n.children);
    }
  };
  walk(tree);
  const byName = (a: Place, b: Place) => a.label.localeCompare(b.label);
  return [
    EVERYWHERE,
    ...[...folders].filter(([, n]) => n > 1).map(([f]): Place => ({ id: `ws:${f}`, label: f, kind: 'folder' })).sort(byName),
    ...[...projects.values()].sort(byName),
  ];
}

/** Where the answer comes from. Empty when it was decided for the place on the screen. */
export function sourceOf(d: Decision, place: Place): string {
  if (d.advisory) return 'Your own preference';
  if (d.scope === 'account') return place.kind === 'all' ? '' : 'From every project';
  if (d.scope === 'workspace') return place.kind === 'folder' ? '' : `From the folder ${d.scope_key.replace(/^ws:/, '')}`;
  return '';
}

const RECORD = 'Do not record anything before I agree. Then record each one with recall_decision_record, with its area and the reason.';
/** The task that lets an AI find an answer for the open areas. */
export function decideTask(areas: string[], place: Place): { title: string; description: string } {
  const where = place.kind === 'project' ? ` for ${place.label}` : place.kind === 'folder' ? ` for the projects in ${place.label}` : '';
  return {
    title: areas.length === 1 ? `Decide${where}: ${areaLabel(areas[0]).toLowerCase()}` : `Decide ${areas.length} open areas${where}`,
    description: [
      `These areas have no decision${where}:`,
      ...areas.map((a) => `- ${areaLabel(a)} (${a}): ${areaQuestion(a)}`),
      '',
      'Read what the code already uses, and search the past conversations with recall_search. Propose one answer for each area, with one sentence that says why.',
      RECORD,
    ].join('\n'),
  };
}
