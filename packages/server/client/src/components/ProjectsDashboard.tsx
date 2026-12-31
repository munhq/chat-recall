// All projects: the list, what to fix in them, and what changed in them.
import React, { useEffect, useMemo, useState } from 'react';
import type { ProjectTreeNode } from '../App';
import { getCodeFindings, getCodeProjects, type CodeFinding, type CodeProjectListed } from '../services/api';
import { useUrlState } from '../services/url-state';
import { healthOf, matchProject, projectAddress, projectKind, shortProject } from '../utils/code-words';
import ActivityTimeline from './ActivityTimeline';
import FindingList from './FindingList';
import { Chip, Input, Note, Page, Plate, SegmentedControl, Tabs } from './primitives';
import { plural, since } from './WorkParts';

interface ProjectsDashboardProps {
  tree: ProjectTreeNode[];
  loaded?: boolean;
  onPick: (id: string) => void;
  toolFilter: string;
  /** Opens the conversation at its changes. */
  onSessionClick: (sessionId: string) => void;
  onOpenSession: (sessionId: string) => void;
  onActiveProjects?: (byProject: Record<string, number>) => void;
  /** What the reader selected on another page. */
  emphasis?: 'critical' | 'hotspots' | null;
}

const VIEWS = [
  { value: 'list', label: 'Projects' },
  { value: 'fix', label: 'What to fix' },
  { value: 'activity', label: 'Activity' },
];
const SORTS = [
  { value: 'recent', label: 'Recent' },
  { value: 'conversations', label: 'Most used' },
  { value: 'health', label: 'Needs work' },
];
const FIRST = 40;

interface Row { id: string; name: string; path?: string; count: number; at: number; code: CodeProjectListed | null }

/** The projects of the tree. A group of projects, and automation runs, are not projects. */
function leaves(nodes: ProjectTreeNode[]): Array<Omit<Row, 'code'>> {
  return nodes.flatMap((n) => {
    const group = n.workspace || n.source === 'untracked' || n.source === 'automation' || n.fullPath.endsWith(':all');
    const own = !group && n.count > 0 ? [{ id: n.fullPath, name: n.name, path: n.projectPath, count: n.count, at: n.lastMtime ?? 0 }] : [];
    return [...own, ...leaves(n.children ?? [])];
  });
}

export default function ProjectsDashboard({ tree, loaded, onPick, toolFilter, onSessionClick, onOpenSession, onActiveProjects, emphasis }: ProjectsDashboardProps) {
  const [view, setView] = useUrlState('show', 'list', { valid: (v) => VIEWS.some((o) => o.value === v), clearOnUnmount: true });
  const [code, setCode] = useState<CodeProjectListed[]>([]);
  useEffect(() => { if (emphasis) setView(emphasis === 'critical' ? 'fix' : 'list'); }, [emphasis]); // eslint-disable-line react-hooks/exhaustive-deps -- the setter is new at each render
  useEffect(() => {
    let on = true;
    getCodeProjects().then((p) => { if (on) setCode(p); }).catch(() => { /* the list shows without the scan results */ });
    return () => { on = false; };
  }, []);

  const rows = useMemo<Row[]>(() => leaves(tree).map((p) => ({ ...p, code: matchProject(code, p.id, p.path) })), [tree, code]);
  const nameOf = useMemo(() => {
    const names = new Map(rows.flatMap((r) => [[r.id, r.name], ...(r.code ? [[r.code.projectId, r.name]] : [])] as Array<[string, string]>));
    return (id: string) => names.get(id) ?? shortProject(id);
  }, [rows]);

  return (
    <Page title="Projects" data-testid="projects">
      <Tabs label="Projects" value={view} onChange={setView} options={VIEWS} />
      {view === 'list' && <List rows={rows} loaded={loaded !== false} sortFirst={emphasis === 'hotspots' ? 'health' : 'recent'} onPick={onPick} />}
      {view === 'fix' && <ToFix nameOf={nameOf} severity={emphasis === 'critical' ? 'critical' : null} onOpenProject={onPick} onOpenSession={onOpenSession} />}
      {view === 'activity' && <ActivityTimeline onSessionClick={onSessionClick} toolFilter={toolFilter} onOpenProject={onPick} onActiveProjects={onActiveProjects} />}
    </Page>
  );
}

const HEALTH_LAST = 101;

function List({ rows, loaded, sortFirst, onPick }: { rows: Row[]; loaded: boolean; sortFirst: string; onPick: (id: string) => void }) {
  const [text, setText] = useState('');
  const [sort, setSort] = useUrlState('sort', sortFirst, { valid: (v) => SORTS.some((o) => o.value === v), clearOnUnmount: true });
  const [all, setAll] = useState(false);
  const found = useMemo(() => {
    const q = text.trim().toLowerCase();
    return rows
      .filter((r) => !q || r.name.toLowerCase().includes(q) || r.id.toLowerCase().includes(q))
      .sort((a, b) => (sort === 'conversations' ? b.count - a.count
        : sort === 'health' ? (a.code?.health?.score ?? HEALTH_LAST) - (b.code?.health?.score ?? HEALTH_LAST) || b.at - a.at
          : b.at - a.at));
  }, [rows, text, sort]);

  if (rows.length === 0) {
    return loaded
      ? <Note title="No projects yet" cmd="npx chat-recall init"><div className="cr-note-p">A project appears here after its first conversation. Run this command on a computer that has your AI tools.</div></Note>
      : <p role="status" className="cr-cv-quiet">Loading projects…</p>;
  }
  return (
    <Plate>
      <div className="cr-find-more cr-proj-tools">
        <Input type="search" icon="search" placeholder="Find a project" aria-label="Find a project" value={text} onChange={(e) => setText(e.target.value)} onClear={() => setText('')} />
        <SegmentedControl label="Order" value={sort} onChange={setSort} options={SORTS} />
      </div>
      {found.length === 0 ? <p className="cr-cv-quiet">No project has this name.</p> : (
        <ul className="cr-rows">
          {(all ? found : found.slice(0, FIRST)).map((r) => {
            const h = r.code?.health;
            const health = healthOf(h?.score);
            const kind = projectKind(r.code?.label);
            const urgent = (h?.critical ?? 0) + (h?.high ?? 0);
            return (
              <li key={r.id}>
                <button type="button" className="cr-row cr-proj" onClick={() => onPick(r.id)}>
                  <span className="cr-proj-name"><b>{r.name}</b>{kind && <Chip size="sm">{kind.label}</Chip>}<small title={r.id}>{projectAddress(r.id)}</small></span>
                  <span className="cr-proj-health">{health ? <><Chip kind={health.kind} size="sm">{health.word}</Chip><small>{urgent > 0 ? `${urgent} to fix first` : 'nothing urgent'}</small></> : <small>Code not scanned</small>}</span>
                  <span><em>{r.count.toLocaleString()}</em><small>{r.count === 1 ? 'conversation' : 'conversations'}</small></span>
                  <span className="cr-proj-files">{r.code && <><em>{r.code.fileCount.toLocaleString()}</em><small>{r.code.fileCount === 1 ? 'file' : 'files'}</small></>}</span>
                  <span className="cr-proj-when"><small>{since(r.at)}</small></span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {found.length > FIRST && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${plural(found.length, 'project')}`}</button>}
    </Plate>
  );
}

function ToFix({ nameOf, severity, onOpenProject, onOpenSession }: { nameOf: (id: string) => string; severity: string | null; onOpenProject: (id: string) => void; onOpenSession: (id: string) => void }) {
  const [findings, setFindings] = useState<CodeFinding[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let on = true;
    getCodeFindings(undefined, { limit: 1000 }).then((f) => { if (on) setFindings(f); }).catch(() => { if (on) setFailed(true); });
    return () => { on = false; };
  }, []);
  if (failed) return <Plate title="The problems did not load"><p className="cr-cv-quiet">Reload the page to try again.</p></Plate>;
  if (!findings) return <p role="status" className="cr-cv-quiet">Loading problems…</p>;
  return <FindingList findings={findings} projectName={nameOf} initialSeverity={severity} onOpenProject={onOpenProject} onOpenSession={onOpenSession} />;
}
