/** The words and the rules that every view of a repository shares. */
import type { CodeFinding, CodeHotspot, CodeProjectListed } from '../services/api';

type ChipKind = 'neutral' | 'ok' | 'warn' | 'err' | 'info';

export const SEVERITIES: Array<{ id: string; label: string; kind: ChipKind; color: string }> = [
  { id: 'critical', label: 'Critical', kind: 'err', color: 'var(--cr-err-500)' },
  { id: 'high', label: 'High', kind: 'neutral', color: 'var(--cr-cat-1)' },
  { id: 'medium', label: 'Medium', kind: 'neutral', color: 'var(--cr-cat-5)' },
  { id: 'low', label: 'Low', kind: 'neutral', color: 'var(--cr-cat-0)' },
];
const LAST = SEVERITIES[SEVERITIES.length - 1];
export const severityOf = (id: string) => SEVERITIES.find((s) => s.id === id) ?? LAST;
const rank = (id: string) => SEVERITIES.indexOf(severityOf(id));

/** The stored category of a finding, in the words of a reader. */
const TOPICS: Record<string, string> = {
  security: 'Security', literal: 'Hardcoded values', unwrap: 'Can crash',
  clone: 'Repeated code', duplication: 'Repeated code', dead_code: 'Unused code', coverage: 'Missing tests',
  coupling: 'Structure', cycle: 'Circular imports', architecture: 'Structure', modularity: 'Structure',
  crossref: 'Unconnected routes', type_drift: 'Types that differ', schema: 'Database', migration: 'Database', manifest: 'Dependencies',
};
export function topicOf(category: string): string {
  const words = category.replace(/[_-]/g, ' ');
  return TOPICS[category.replace(/-/g, '_')] ?? (words.charAt(0).toUpperCase() + words.slice(1));
}

export function healthOf(score: number | null | undefined): { word: string; kind: ChipKind } | null {
  if (score == null) return null;
  if (score >= 70) return { word: 'Good', kind: 'ok' };
  if (score >= 40) return { word: 'Needs work', kind: 'warn' };
  return { word: 'Poor', kind: 'err' };
}

/** What a project is. The advice for the AI follows it. */
export const PROJECT_KINDS = [
  { value: 'poc', label: 'Prototype', effect: 'The AI can reset the database and move fast.' },
  { value: 'production', label: 'Production', effect: 'The AI is told to back up data before it changes or removes it.' },
  { value: 'engineering', label: 'Engineering', effect: 'The AI is told to add tests and a review to each change.' },
];
export const projectKind = (label?: string | null) => PROJECT_KINDS.find((k) => k.value === label);

/** `git:host/owner/repo` and a folder path both read as their last part. */
export const shortProject = (id: string): string => id.replace(/\/+$/, '').split(/[/:]/).pop() || id;
/** The id without its prefix: `host/owner/repo`, or the folder path. */
export const projectAddress = (id: string): string => id.replace(/^(git|path|ws):/, '');

export function matchProject<P extends Pick<CodeProjectListed, 'projectId' | 'rootPath'>>(projects: P[], id: string, path?: string): P | null {
  const folder = path?.replace(/\/+$/, '');
  return projects.find((p) => p.projectId === id) ?? (folder ? projects.find((p) => p.rootPath.replace(/\/+$/, '') === folder) : undefined) ?? null;
}

export const placeOf = (f: { file: string; line?: number | null }): string => (f.line ? `${f.file}:${f.line}` : f.file);

export interface FindingGroup {
  key: string;
  severity: string;
  projectId: string;
  category: string;
  title: string;
  why: string;
  items: CodeFinding[];
}

/** One row for each rule that a project breaks, the worst first. */
export function groupFindings(findings: CodeFinding[]): FindingGroup[] {
  const groups = new Map<string, FindingGroup>();
  for (const f of findings) {
    const key = [f.severity, f.projectId, f.category, f.rule].join('|');
    const g = groups.get(key);
    if (g) g.items.push(f);
    else groups.set(key, { key, severity: f.severity, projectId: f.projectId, category: f.category, title: f.title, why: f.why, items: [f] });
  }
  return [...groups.values()].sort((a, b) => rank(a.severity) - rank(b.severity) || b.items.length - a.items.length);
}

/** One request that covers each place of a group. */
export function groupPrompt(g: FindingGroup): string {
  if (g.items.length === 1) return g.items[0].agentPrompt;
  return `${g.items[0].agentPrompt}\n\nThe same problem is in ${g.items.length} places. Fix each one:\n${g.items.map((f) => `- ${placeOf(f)}`).join('\n')}`;
}

export function hotspotPrompt(h: CodeHotspot): string {
  return `${h.file} changed ${h.churn} times and has a complexity of ${h.complexity}.${h.aiAuthored ? ' An AI wrote most of it.' : ''}
Run codeindex get_change_impact on it first. Add tests for its critical paths. Then propose small changes that make it simpler. Show the plan and the first diff.`;
}

export interface FileRole { id: string; label: string; color: string; why: string; prompt: (file: string) => string }
export const FILE_ROLES: FileRole[] = [
  {
    id: 'god', label: 'Does too much', color: 'var(--cr-err-500)',
    why: 'Many files use it and it uses many files. A change here can break a lot.',
    prompt: (f) => `Many files import ${f}, and it imports many files. Use codeindex get_imports and get_imported_by to list both sides. Then propose how to split it into parts with one job each.`,
  },
  {
    id: 'cycle', label: 'In a circular import', color: 'var(--cr-warn-500)',
    why: 'These files import each other, so none of them can be built or tested alone.',
    prompt: (f) => `Break this circular import:\n${f}\nMove the shared type or interface into a new module. Use codeindex get_imports to confirm the imports, then show the change.`,
  },
  {
    id: 'driver', label: 'Depends on many files', color: 'var(--cr-cat-1)',
    why: 'It breaks when one of the many files that it uses changes.',
    prompt: (f) => `${f} imports many files. Run codeindex get_imports to list them. Then propose which ones to put behind an interface.`,
  },
  {
    id: 'stable', label: 'Used by many files', color: 'var(--cr-cat-2)',
    why: 'A change here reaches many files, so it needs good tests.',
    prompt: (f) => `Many files depend on ${f}. Run codeindex get_imported_by to list them. Then check that it has good tests and a stable interface before a change.`,
  },
  {
    id: 'island', label: 'Not connected', color: 'var(--cr-cat-0)',
    why: 'No file imports it and it imports no file. It can be unused.',
    prompt: (f) => `No file imports ${f}, and it imports no file. Check with codeindex find_callers and look for entry points. If nothing uses it, remove it.`,
  },
];
