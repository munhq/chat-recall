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
  setView?: (v: 'home' | 'decisions' | 'projects' | 'search' | 'sessions' | 'memory' | 'tasks' | 'toolkit' | 'security' | 'health' | 'settings' | 'account' | 'admin' | 'team') => void;
  /** Views this deployment supports (/api/capabilities). Absent = all. */
  enabledViews?: Set<string>;
  /** Collector facts for the footer status chip. Absent = render nothing. */
  sync?: SyncFacts | null;
}

// Primary navigation — the single source of truth for the whole app now that
// nav lives in the left rail (the topbar is brand · search · actions only).
// Every destination is visible; nothing hides behind a "More" overflow.
// Order = the daily loop: the spine (Overview → Conversations → Projects)
// first, then the intelligence surfaces, then Security & Deployment last.
type NavId = 'home' | 'decisions' | 'search' | 'sessions' | 'projects' | 'tasks' | 'toolkit' | 'security';
const NAV_ITEMS: Array<{ id: NavId; label: string; icon: string }> = [
  { id: 'home', label: 'Overview', icon: 'home' },
  // Second, because it is the only screen that answers a question before work
  // starts rather than after. The register is ACCOUNT-wide and governs every
  // project, yet its one mount was inside a project workspace — so the only way
  // to read a cross-project rule was to pick a project it was not about.
  { id: 'decisions', label: 'Decisions', icon: 'book' },
  { id: 'search', label: 'Conversations', icon: 'message' },
  // Sessions is the live half of Conversations: the sessions that are running
  // now and the mail they send each other, not the transcripts they leave.
  { id: 'sessions', label: 'Sessions', icon: 'terminal' },
  { id: 'projects', label: 'Projects', icon: 'folder' },
  // Not under Team: the board works for one person (your own cards), and only
  // ASSIGNING to someone else needs a team. Buried inside the team-gated view it
  // was invisible to every Solo customer who now pays for it.
  { id: 'tasks', label: 'Tasks', icon: 'check' },
  // Team is NOT a rail item. Its Tasks tab rendered the same board the Tasks
  // item renders; its member activity now sits on Overview, beside the rest of
  // "what happened"; and its sharing control is a setting, filed under Settings.
  // ?view=team still resolves for anyone holding the link.
  { id: 'toolkit', label: 'Skills & tools', icon: 'terminal' },
  { id: 'security', label: 'Security', icon: 'shield' },
  // System health is NOT a rail item. It is one status panel, and a status
  // belongs in a persistent indicator that is right most of the time and loud
  // when it is not — see SyncChip in the rail footer, which opens this page.
  // The ?view=health deep link still resolves, and enabledViews never gates it.
];

const SYNC_TONE_COLOR: Record<string, string> = {
  ok: 'var(--cr-ok-500)',
  busy: 'var(--cr-info-500)',
  warn: 'var(--cr-warn-500)',
  unknown: 'var(--cr-fg-3)',
};

/**
 * The collector status, and the door to System health.
 *
 * It renders whether or not the facts arrived. System health left the rail for
 * this chip, so the chip IS the route to that page — a version that disappeared
 * when /api/status/sync failed took the only door with it, which is strictly
 * worse than the rail slot it replaced. With no facts the dot is grey and the
 * label says so; the button still opens the page that explains why.
 */
function SyncChip({ sync, onOpen }: { sync: SyncFacts | null; onOpen: () => void }) {
  const tone = sync ? syncTone(sync) : 'unknown';
  const label = sync ? syncLabel(sync) : 'Sync status unavailable';
  return (
    <button
      type="button"
      onClick={onOpen}
      data-testid="sync-chip"
      title="Open system health"
      style={{
        display: 'flex', alignItems: 'center', gap: 8, width: '100%',
        padding: '10px 14px', background: 'none', cursor: 'pointer',
        border: 0, borderTop: '1px solid var(--cr-line-1)',
        color: 'var(--cr-fg-3)', font: 'inherit', fontSize: 12.5, textAlign: 'left',
      }}
    >
      <span style={{
        width: 8, height: 8, borderRadius: '50%', flexShrink: 0,
        background: SYNC_TONE_COLOR[tone] ?? 'var(--cr-fg-3)',
      }} />
      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {label}
      </span>
    </button>
  );
}

/**
 * Which filters actually DO something on each view.
 *
 * The rail renders on every view, so the source pills and the project tree were
 * present on all nine — and changed nothing on five of them, because those
 * screens receive neither `toolFilter` nor `projectFilter`. A control that looks
 * live and does nothing teaches the reader the controls are unreliable, and
 * that lesson then applies on the screens where they work.
 *
 * A view absent from this map gets neither filter.
 */
const VIEW_FILTERS: Record<string, { tool?: boolean; project?: boolean }> = {
  search:    { tool: true, project: true },   // sessions and the note corpus
  projects:  { tool: true, project: true },   // the workspace spine
  decisions: { project: true },               // scopes the register; no per-tool register
  toolkit:   { tool: true },                  // per-tool coverage; projects mean nothing here
  // home, tasks, team, security and health read neither. Security groups by
  // project inside its own views; Team fetches its own scope.
};

// Tool source list comes from the central tools module — adding a tool
// there automatically appears here. See services/tools.ts.

export default function Sidebar({
  tree, totalCount, selected, onSelect,
  toolFilter, setToolFilter,
  extraSections,
  view, setView,
  enabledViews,
  sync,
}: SidebarProps) {
  const navItems = NAV_ITEMS.filter((n) => !enabledViews || enabledViews.has(n.id));
  const filters = VIEW_FILTERS[view ?? ''] ?? {};
  return (
    <aside
      id="cr-sidebar-drawer"
      className="cr-sidebar"
      data-testid="project-sidebar"
      aria-label="Navigation and filters"
      style={{
        flex: '0 0 var(--cr-sidebar-w)',
        background: 'var(--cr-ink-1)',
        borderRight: '1px solid var(--cr-line-1)',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      }}
    >
      <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>
        {/* Primary nav rail — always visible (desktop + mobile drawer). Each
            item carries the canonical `nav-<id>` test id the e2e suite drives. */}
        {setView && (
          <>
            <nav className="cr-nav" aria-label="Primary">
              {navItems.map((n) => {
                const on = view === n.id;
                return (
                  <button
                    key={n.id}
                    type="button"
                    className={`cr-nav-item${on ? ' active' : ''}`}
                    onClick={() => setView(n.id)}
                    data-testid={`nav-${n.id}`}
                    aria-current={on ? 'page' : undefined}
                    title={n.label}
                  >
                    <span className="cr-nav-item-icon"><Icon name={n.icon} size={17} /></span>
                    <span className="cr-nav-item-label">{n.label}</span>
                  </button>
                );
              })}
            </nav>
            <div className="cr-sidebar-divider" />
          </>
        )}

        {/* Source filter. A uniform 2-column grid of quiet chips, one per AI
            tool (+ "All"). Each chip's colour identity is a single small dot —
            the loud tool colours stay on the conversation rows; here they'd be
            confetti. Selection = solid fill + left accent, the same "you are
            here" language the project rows use. See .cr-tool-rail in index.css. */}
        {filters.tool && (
        <>
        <div style={{ padding: '12px 12px 0' }}>
          <div className="cr-sidebar-section-label" style={{ marginBottom: 4 }}>Source</div>
        </div>
        <div className="cr-tool-rail">
          {TOOL_SOURCES.map((t) => {
            const active = toolFilter === t.id;
            const isAll = t.id === 'all';
            const color = isAll ? 'var(--cr-brand-500)' : (t as { color?: string }).color;
            const surf = isAll ? 'var(--cr-brand-surf)' : (t as { surf?: string }).surf;
            return (
              <button
                key={t.id}
                onClick={() => setToolFilter(t.id)}
                data-testid={`tool-filter-${t.id}`}
                aria-current={active ? 'true' : undefined}
                className={`cr-tool-pill${active ? ' active' : ''}${isAll ? ' cr-tool-pill-all' : ''}`}
                title={t.label}
                style={{
                  ['--cr-pill-color' as string]: color,
                  ['--cr-pill-surf' as string]: surf,
                } as React.CSSProperties}
              >
                <span className="cr-tool-pill-dot" />
                <span className="cr-tool-pill-label">{isAll ? 'All' : t.label}</span>
              </button>
            );
          })}
        </div>
        </>
        )}

        {(extraSections || []).map((section) => (
          <React.Fragment key={section.heading}>
            <div className="cr-sidebar-divider" />
            <div style={{ padding: '10px 12px 0' }}>
              <div className="cr-sidebar-section-label">{section.heading}</div>
            </div>
            <div style={{ padding: '2px 12px 6px', display: 'flex', flexDirection: 'column', gap: 1 }}>
              {section.rows.map((row) => (
                <SidebarRowItem
                  key={row.id}
                  active={row.on}
                  onClick={row.onClick}
                  data-testid={row.testId}
                  icon={
                    row.swatch ?? (
                      <span style={{
                        width: 8, height: 8, borderRadius: '50%',
                        background: row.on ? 'var(--cr-brand-500)' : 'var(--cr-fg-3)',
                        opacity: row.on ? 1 : 0.4, flexShrink: 0,
                      }} />
                    )
                  }
                  label={row.label}
                  count={row.count}
                />
              ))}
            </div>
          </React.Fragment>
        ))}

        {/* Recent: the leaf projects you touched most recently, so the thing
            you're likely to want is at the top instead of buried in a workspace
            sorted by lifetime count. Excludes grouping/automation/untracked. */}
        {(() => {
          const recent = recentProjects(tree, 5);
          if (recent.length === 0) return null;
          return (
            <>
              <div className="cr-sidebar-divider" />
              <div style={{ padding: '10px 12px 2px' }}>
                <div className="cr-sidebar-section-label" style={{ marginBottom: 0 }}>Recent</div>
              </div>
              <div style={{ padding: '2px 12px 4px', display: 'flex', flexDirection: 'column', gap: 1 }}>
                {recent.map((node) => (
                  <ProjectRow key={`recent-${node.fullPath}`} node={node} depth={0}
                    selected={selected} onSelect={onSelect} showRecency />
                ))}
              </div>
            </>
          );
        })()}

        {filters.project && (
        <>
        <div className="cr-sidebar-divider" />
        <div style={{ padding: '10px 12px 4px' }}>
          <div className="cr-sidebar-section-label" style={{ marginBottom: 0 }}>Projects</div>
        </div>
        <div style={{ padding: '4px 12px 16px', display: 'flex', flexDirection: 'column', gap: 1 }}>
          <SidebarRowItem
            active={selected === null}
            onClick={() => onSelect(null)}
            data-testid="project-all"
            icon={<Icon name="database" size={14} />}
            label="All Projects"
            count={totalCount}
          />
          {tree.map((node) => (
            <TreeRow
              key={node.fullPath}
              node={node}
              depth={0}
              selected={selected}
              onSelect={onSelect}
            />
          ))}
        </div>
        </>
        )}
      </div>

      {/* Collector status. Quiet when healthy, which is the point: a green row
          in the rail earns its place only by being the one thing that turns
          amber when sync stops. Opens the panel that used to hold a rail slot. */}
      {setView && <SyncChip sync={sync ?? null} onOpen={() => setView('health')} />}
    </aside>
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

/** A single leaf project — name, optional recency, right-aligned tabular
 *  count. No avatar tile (it encoded nothing); the count + recency carry the
 *  signal. Selected state gets the accent bar via the shared .active class. */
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
    <div
      onClick={() => onSelect(node.fullPath)}
      data-testid="project-item"
      data-path={node.fullPath}
      className={`cr-sidebar-row${isSelected ? ' active' : ''}${depth > 0 ? ' indent' : ''}`}
      title={node.orphan ? `${node.name} (folder no longer exists)` : node.name}
      style={{
        paddingLeft: 8 + depth * 14, paddingRight: 8, height: 30,
        opacity: node.orphan ? 0.5 : muted ? 0.75 : 1,
        fontStyle: node.orphan ? 'italic' : undefined,
      }}
    >
      <span className="cr-sidebar-row-label" style={{ fontSize: 13 }}>{label}</span>
      {node.orphan && (
        <span style={{ marginLeft: 6, fontSize: 12, padding: '1px 4px', borderRadius: 0,
          background: 'var(--cr-ink-2)', color: 'var(--cr-fg-3)', letterSpacing: '0.04em', textTransform: 'uppercase' }}
          title="The original folder for this transcript no longer exists on disk">orphan</span>
      )}
      {showRecency && node.lastMtime && (
        <span style={{ fontSize: 12.5, color: 'var(--cr-fg-3)', fontFamily: 'var(--cr-font-annot)', marginLeft: 8 }}>
          {relTime(node.lastMtime)}
        </span>
      )}
      <span className="cr-sidebar-row-count"
        style={{ fontFamily: 'var(--cr-font-annot)', fontVariantNumeric: 'tabular-nums', marginLeft: 8 }}>
        {node.totalCount.toLocaleString()}
      </span>
    </div>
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
  // Automation + untracked start collapsed (noise, kept out of the way);
  // real workspaces open so you see your repos.
  const [open, setOpen] = useState(!muted);
  const isSelected = selected === node.fullPath;

  // Leaf project → clean ProjectRow.
  if (!hasChildren) {
    return <ProjectRow node={node} depth={depth} selected={selected} onSelect={onSelect} muted={muted} />;
  }

  // Group row (workspace / automation / untracked): chevron + folder/archive.
  return (
    <>
      <div
        onClick={() => onSelect(node.fullPath)}
        data-testid="project-folder"
        data-path={node.fullPath}
        className={`cr-sidebar-row${isSelected ? ' active' : ''}${depth > 0 ? ' indent' : ''}`}
        title={node.name}
        style={{
          paddingLeft: 8 + depth * 14, paddingRight: 8, height: 32,
          opacity: muted ? 0.7 : 1,
          color: muted ? 'var(--cr-fg-2)' : undefined,
        }}
      >
        <span className="cr-sidebar-row-icon">
          <button
            type="button"
            data-testid="tree-chevron"
            onClick={(e) => { e.stopPropagation(); setOpen(!open); }}
            /* It draws an 11px chevron and nothing else, so without these it is
               a button a screen reader announces as "button" and nothing more,
               and it reads the same whether the folder is open or shut. */
            aria-label={`${open ? 'Collapse' : 'Expand'} ${node.name}`}
            aria-expanded={open}
            title={open ? 'Collapse' : 'Expand'}
            /* 18px drawn, 44px tappable. The hit area grows through a negative
               margin so the row's own rhythm is untouched — WCAG 2.5.8 asks for
               the target, not the ink. */
            style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'transparent',
              border: 'none', padding: 13, margin: -13, cursor: 'pointer', width: 44, height: 44,
              boxSizing: 'border-box', color: 'inherit', borderRadius: 0, flex: '0 0 auto' }}
          >
            <Icon name="chevronRight" size={11}
              style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform 0.15s' }} />
          </button>
          <Icon name={muted ? 'archive' : 'folder'} size={13}
            style={{ marginLeft: 2, opacity: isSelected ? 1 : 0.6 }} />
        </span>
        <span className="cr-sidebar-row-label" style={{ fontWeight: muted ? 400 : 600 }}>{node.name}</span>
        <span className="cr-sidebar-row-count"
          style={{ fontFamily: 'var(--cr-font-annot)', fontVariantNumeric: 'tabular-nums' }}>
          {node.totalCount.toLocaleString()}
        </span>
      </div>

      {open && node.children.map((c) => (
        <TreeRow key={c.fullPath} node={c} depth={depth + 1} selected={selected} onSelect={onSelect} />
      ))}
    </>
  );
}

function SidebarRowItem({
  active, onClick, icon, label, count,
  'data-testid': testId,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  count?: number;
  'data-testid'?: string;
}) {
  return (
    // Selection is announced, not only painted. The row carried its state in a
    // CSS class alone, so a screen reader was told nothing about which project
    // is selected — and the tool pills beside it already set aria-current, so
    // the two halves of one sidebar disagreed about whether state is speakable.
    <div
      onClick={onClick}
      data-testid={testId}
      aria-current={active ? 'true' : undefined}
      className={`cr-sidebar-row${active ? ' active' : ''}`}
      title={label}
    >
      <span className="cr-sidebar-row-icon">{icon}</span>
      <span className="cr-sidebar-row-label">{label}</span>
      {count != null && (
        <span className="cr-sidebar-row-count" style={{ opacity: active ? 1 : 0.7 }}>
          {count}
        </span>
      )}
    </div>
  );
}
