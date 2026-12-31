import React, { useState } from 'react';
import { Icon } from './primitives';
import { TOOL_SOURCES } from '../services/tools';
import { syncTone, syncLabel, type SyncFacts } from '../services/sync-label';
import type { ProjectTreeNode } from '../App';

export interface SidebarSection {
  heading: string;
  rows: SidebarSectionRow[];
}

export interface SidebarSectionRow {
  id: string;
  label: string;
  count?: number;
  swatch?: React.ReactNode;
  on: boolean;
  onClick: () => void;
  testId?: string;
}

interface SidebarProps {
  tree: ProjectTreeNode[];
  totalCount: number;
  selected: string | null;
  onSelect: (p: string | null) => void;
  toolFilter: string;
  setToolFilter: (t: string) => void;
  extraSections?: SidebarSection[];
  view?: string;
  setView?: (v: 'home' | 'decisions' | 'projects' | 'search' | 'sessions' | 'memory' | 'tasks' | 'toolkit' | 'security' | 'tokens' | 'health' | 'settings' | 'account' | 'admin' | 'team') => void;
  /** Views this deployment supports (/api/capabilities). Absent = all. */
  enabledViews?: Set<string>;
  /** Collector facts for the footer status chip. Absent = render nothing. */
  sync?: SyncFacts | null;
}

type NavId = 'home' | 'decisions' | 'search' | 'sessions' | 'projects' | 'tasks' | 'toolkit' | 'security' | 'tokens' | 'team' | 'health' | 'settings' | 'admin';
interface NavEntry { id: NavId; label: string; icon: string; tip: string }

/**
 * Primary navigation, the one list for the rail and for the phone bar.
 * The groups follow the question a person comes with: what happened, what it
 * cost and what is at risk, who works now, how this is set up.
 */
const NAV_GROUPS: Array<{ name: string; items: NavEntry[] }> = [
  {
    name: 'Your work',
    items: [
      { id: 'home', label: 'Home', icon: 'home', tip: 'What needs attention, and what happened' },
      { id: 'search', label: 'History', icon: 'message', tip: 'Past conversations, plans and notes' },
      { id: 'projects', label: 'Projects', icon: 'folder', tip: 'Conversations and code findings for each repository' },
      { id: 'tasks', label: 'Tasks', icon: 'check', tip: 'Tasks, with the session that did the work' },
    ],
  },
  {
    name: 'What it holds',
    items: [
      { id: 'tokens', label: 'Tokens', icon: 'chart', tip: 'Tokens by account, model, tool and computer' },
      { id: 'decisions', label: 'Decisions', icon: 'book', tip: 'Decisions recorded for your projects' },
      { id: 'security', label: 'Security', icon: 'shield', tip: 'Passwords and keys found in your conversations' },
      { id: 'toolkit', label: 'Skills & tools', icon: 'sparkle', tip: 'Skills, agents and MCP servers on your computers' },
    ],
  },
  {
    name: 'People and sessions',
    items: [
      { id: 'sessions', label: 'Live sessions', icon: 'terminal', tip: 'Agent sessions that run now' },
      { id: 'team', label: 'Team', icon: 'users', tip: 'Members, shared projects and invitations' },
    ],
  },
  {
    name: 'Setup',
    items: [
      { id: 'health', label: 'Computers', icon: 'laptop', tip: 'The computers that sync, and their problems' },
      { id: 'settings', label: 'Settings', icon: 'settings', tip: 'What syncs, what is stored, and alerts' },
      { id: 'admin', label: 'Admin', icon: 'server', tip: 'All workspaces of this server' },
    ],
  },
];

const PHONE_BAR: NavId[] = ['home', 'search', 'projects', 'tokens'];
const NAV_BY_ID = new Map(NAV_GROUPS.flatMap((g) => g.items).map((n) => [n.id, n]));
/** The test handle of the entries that had one before they joined the rail. */
const NAV_TEST_ID: Partial<Record<NavId, string>> = { settings: 'open-settings', admin: 'open-admin' };

/** The bottom bar of a phone: four places, and the drawer with the rest. */
export function PhoneBar({ view, setView, enabledViews, menuOpen, onMenu }: {
  view: string;
  setView: (v: NavId) => void;
  enabledViews?: Set<string>;
  menuOpen: boolean;
  onMenu: () => void;
}) {
  const items = PHONE_BAR.map((id) => NAV_BY_ID.get(id)!).filter((n) => !enabledViews || enabledViews.has(n.id));
  return (
    <nav className="cr-tabbar" aria-label="Main">
      {items.map((n) => (
        <button key={n.id} type="button" aria-current={view === n.id && !menuOpen ? 'page' : undefined} onClick={() => setView(n.id)}>
          <Icon name={n.icon} size={22} />
          {n.label}
        </button>
      ))}
      <button type="button" onClick={onMenu} aria-expanded={menuOpen} aria-controls="cr-sidebar-drawer" data-testid="open-mobile-menu">
        <Icon name={menuOpen ? 'x' : 'menu'} size={22} />
        {menuOpen ? 'Close' : 'More'}
      </button>
    </nav>
  );
}

const SYNC_TONE_COLOR: Record<string, string> = {
  ok: 'var(--cr-ok-500)',
  busy: 'var(--cr-info-500)',
  warn: 'var(--cr-warn-500)',
  unknown: 'var(--cr-fg-3)',
};

/**
 * The sync state, and the only door to System health. It renders without the
 * facts too: the page behind it explains why they are absent.
 */
function SyncChip({ sync, onOpen }: { sync: SyncFacts | null; onOpen: () => void }) {
  const tone = sync ? syncTone(sync) : 'unknown';
  return (
    <button type="button" className="cr-sync" onClick={onOpen} data-testid="sync-chip" title="Open Computers">
      <span className="cr-dot" style={{ ['--cr-dot' as string]: SYNC_TONE_COLOR[tone] }} />
      <span className="cr-sidebar-row-label">{sync ? syncLabel(sync) : 'Sync state unknown'}</span>
    </button>
  );
}

/**
 * The filters each view reads. A view that is absent gets none, so every
 * control in the rail changes the page beside it.
 */
const VIEW_FILTERS: Record<string, { tool?: boolean; project?: boolean }> = {
  search:    { tool: true, project: true },   // sessions and the note corpus
  projects:  { tool: true, project: true },   // the workspace spine
  // Every other view has its own controls on the page.
};


export default function Sidebar({
  tree, totalCount, selected, onSelect,
  toolFilter, setToolFilter,
  extraSections,
  view, setView,
  enabledViews,
  sync,
}: SidebarProps) {
  const navGroups = NAV_GROUPS
    .map((g) => ({ ...g, items: g.items.filter((n) => !enabledViews || enabledViews.has(n.id)) }))
    .filter((g) => g.items.length > 0);
  const filters = VIEW_FILTERS[view ?? ''] ?? {};
  const recent = filters.project ? recentProjects(tree, 5) : [];
  return (
    <aside id="cr-sidebar-drawer" className="cr-sidebar" data-testid="project-sidebar" aria-label="Navigation and filters">
      <div className="cr-sidebar-scroll">
        {setView && (
          <nav className="cr-nav" aria-label="Primary">
            {navGroups.map((g) => (
              <div key={g.name} className="cr-nav-group" role="group" aria-label={g.name}>
                {g.items.map((n) => {
                  const on = view === n.id;
                  return (
                    <button
                      key={n.id}
                      type="button"
                      className={`cr-nav-item${on ? ' active' : ''}`}
                      onClick={() => setView(n.id)}
                      data-testid={NAV_TEST_ID[n.id] ?? `nav-${n.id}`}
                      aria-current={on ? 'page' : undefined}
                      title={n.tip}
                    >
                      <span className="cr-nav-item-icon"><Icon name={n.icon} size={19} /></span>
                      <span className="cr-sidebar-row-label">{n.label}</span>
                    </button>
                  );
                })}
              </div>
            ))}
          </nav>
        )}

        {filters.tool && (
          <Section heading="Tool">
            {TOOL_SOURCES.map((t) => {
              const all = t.id === 'all';
              return (
                <SidebarRowItem
                  key={t.id}
                  active={toolFilter === t.id}
                  onClick={() => setToolFilter(t.id)}
                  data-testid={`tool-filter-${t.id}`}
                  icon={<span className="cr-dot" style={{ ['--cr-dot' as string]: all ? 'var(--cr-fg-3)' : (t as { color?: string }).color }} />}
                  label={all ? 'All tools' : t.label}
                  pressed
                />
              );
            })}
          </Section>
        )}

        {(extraSections || []).map((section) => (
          <Section key={section.heading} heading={section.heading}>
            {section.rows.map((row) => (
              <SidebarRowItem
                key={row.id}
                active={row.on}
                onClick={row.onClick}
                data-testid={row.testId}
                icon={row.swatch}
                label={row.label}
                count={row.count}
              />
            ))}
          </Section>
        ))}

        {recent.length > 0 && (
          <Section heading="Recent">
            {recent.map((node) => (
              <ProjectRow key={`recent-${node.fullPath}`} node={node} depth={0} selected={selected} onSelect={onSelect} showRecency />
            ))}
          </Section>
        )}

        {filters.project && (
          <Section heading="Projects">
            <SidebarRowItem
              active={selected === null}
              onClick={() => onSelect(null)}
              data-testid="project-all"
              label="All projects"
              count={totalCount}
            />
            {tree.map((node) => (
              <TreeRow key={node.fullPath} node={node} depth={0} selected={selected} onSelect={onSelect} />
            ))}
          </Section>
        )}
      </div>

      {setView && (
        <div className="cr-sidebar-foot">
          <SyncChip sync={sync ?? null} onOpen={() => setView('health')} />
        </div>
      )}
    </aside>
  );
}

function Section({ heading, children }: { heading: string; children: React.ReactNode }) {
  return (
    <section className="cr-sidebar-section">
      <h2 className="cr-sidebar-section-label">{heading}</h2>
      {children}
    </section>
  );
}

/** Newest-first leaf projects (real repos/paths, not workspace/automation/
 *  untracked group rows) — the "Recent" shortcut list. */
function recentProjects(tree: ProjectTreeNode[], limit: number): ProjectTreeNode[] {
  const leaves: ProjectTreeNode[] = [];
  const walk = (nodes: ProjectTreeNode[]) => {
    for (const n of nodes) {
      const isGroup = n.source === 'automation' || n.source === 'untracked' || n.fullPath.endsWith(':all');
      if (isGroup) continue;                       // skip group rows + their children
      if (n.children.length > 0) { walk(n.children); continue; }  // workspace → descend
      if (n.lastMtime && !n.orphan) leaves.push(n);
    }
  };
  walk(tree);
  return leaves.sort((a, b) => (b.lastMtime ?? 0) - (a.lastMtime ?? 0)).slice(0, limit);
}

/** Compact relative time: "now", "3h", "2d", "5w". */
function relTime(ms?: number): string {
  if (!ms) return '';
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 90) return 'now';
  const m = s / 60; if (m < 60) return `${Math.round(m)}m`;
  const h = m / 60; if (h < 24) return `${Math.round(h)}h`;
  const d = h / 24; if (d < 7) return `${Math.round(d)}d`;
  const w = d / 7; if (w < 52) return `${Math.round(w)}w`;
  return `${Math.round(d / 365)}y`;
}

/** One project: its name, when it was last active, and its session count. */
function ProjectRow({
  node, depth, selected, onSelect, showRecency, muted,
}: {
  node: ProjectTreeNode;
  depth: number;
  selected: string | null;
  onSelect: (p: string | null) => void;
  showRecency?: boolean;
  muted?: boolean;
}) {
  const isSelected = selected === node.fullPath;
  const label = depth > 0 ? (node.name.split('/').pop() || node.name) : node.name;
  return (
    <button
      type="button"
      onClick={() => onSelect(node.fullPath)}
      data-testid="project-item"
      data-path={node.fullPath}
      aria-current={isSelected ? 'true' : undefined}
      className={`cr-sidebar-btn cr-sidebar-row${isSelected ? ' active' : ''}`}
      title={node.orphan ? `${node.name} (the folder no longer exists)` : node.name}
      style={{ paddingLeft: 12 + depth * 14 }}
    >
      <span className="cr-sidebar-row-label" style={muted || node.orphan ? { color: 'var(--cr-fg-3)' } : undefined}>{label}</span>
      {node.orphan && <span className="cr-sidebar-row-count">no folder</span>}
      {showRecency && node.lastMtime && <span className="cr-sidebar-row-count">{relTime(node.lastMtime)}</span>}
      {!showRecency && <span className="cr-sidebar-row-count">{node.totalCount.toLocaleString()}</span>}
    </button>
  );
}

function TreeRow({
  node, depth, selected, onSelect,
}: {
  node: ProjectTreeNode;
  depth: number;
  selected: string | null;
  onSelect: (p: string | null) => void;
}) {
  const hasChildren = node.children.length > 0;
  const isAutomation = node.source === 'automation';
  const isUntracked = node.source === 'untracked';
  const muted = isAutomation || isUntracked;
  const [open, setOpen] = useState(!muted);
  const isSelected = selected === node.fullPath;

  if (!hasChildren) {
    return <ProjectRow node={node} depth={depth} selected={selected} onSelect={onSelect} muted={muted} />;
  }

  // Two buttons side by side: one opens the branch, one selects it.
  return (
    <>
      <div className={`cr-sidebar-row${isSelected ? ' active' : ''}`} style={{ paddingLeft: 4 + depth * 14, gap: 2 }}>
        <button
          type="button"
          data-testid="tree-chevron"
          onClick={() => setOpen(!open)}
          aria-label={`${open ? 'Collapse' : 'Expand'} ${node.name}`}
          aria-expanded={open}
          className="cr-iconbtn"
          style={{ width: 24, height: 28 }}
        >
          <Icon name="chevronRight" size={14}
            style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform var(--cr-dur-fast) var(--cr-ease)' }} />
        </button>
        <button
          type="button"
          onClick={() => onSelect(node.fullPath)}
          data-testid="project-folder"
          data-path={node.fullPath}
          aria-current={isSelected ? 'true' : undefined}
          title={node.name}
          className="cr-sidebar-btn"
          style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 0, minHeight: 34, padding: 0, fontWeight: muted ? 450 : 650 }}
        >
          <span className="cr-sidebar-row-label">{node.name}</span>
          <span className="cr-sidebar-row-count" style={{ fontWeight: 450 }}>{node.totalCount.toLocaleString()}</span>
        </button>
      </div>

      {open && node.children.map((c) => (
        <TreeRow key={c.fullPath} node={c} depth={depth + 1} selected={selected} onSelect={onSelect} />
      ))}
    </>
  );
}

function SidebarRowItem({
  active, onClick, icon, label, count, pressed,
  'data-testid': testId,
}: {
  active: boolean;
  onClick: () => void;
  icon?: React.ReactNode;
  label: string;
  count?: number;
  /** The row is a filter that stays on, so it reports a pressed state. */
  pressed?: boolean;
  'data-testid'?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId}
      aria-pressed={pressed ? active : undefined}
      aria-current={!pressed && active ? 'true' : undefined}
      className={`cr-sidebar-btn cr-sidebar-row${active ? ' active' : ''}`}
      title={label}
    >
      {icon && <span className="cr-sidebar-row-icon">{icon}</span>}
      <span className="cr-sidebar-row-label">{label}</span>
      {count != null && <span className="cr-sidebar-row-count">{count.toLocaleString()}</span>}
    </button>
  );
}
