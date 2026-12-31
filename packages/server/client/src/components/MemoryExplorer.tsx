/** Plans, instruction files, tasks, pasted text, commands and diary: search or browse them, and open one. */

import React, { useState, useEffect, useMemo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { SyntaxHighlighter, vscDarkPlus } from './CodeBlock';
import { Icon, Button, Input, SourceBadge, ToolBadge, pressableProps, Schedule, Tabs } from './primitives';
import { useSidebarExtrasRegister } from '../context/sidebar-extras';
import type {
  SourceType,
  MemoryMetadataRow,
  MemoryLinkRow,
  MemorySearchResult,
  MemoryStatus,
} from '../services/api';
import {
  searchMemory,
  getMemoryStatus,
  getMemoryLinks,
  browseMemory,
  reindexMemory,
  getMemoryItemContent,
  getMemoryItem,
} from '../services/api';

// Sessions live under the Conversations tab — Memory is for non-session memory
// primitives. Skills / MCPs / Agents are config-y and live under the new
// Toolkit tab, not here.
const SOURCE_TABS: Array<{ id: SourceType | 'all'; label: string }> = [
  { id: 'all', label: 'Everything' },
  { id: 'plan', label: 'Plans' },
  // CLAUDE.md / GEMINI.md / AGENTS.md all live in this source type, so the
  // label names what the files ARE. "Notes" named none of them and read as
  // something the user had typed.
  { id: 'claude_md', label: 'Instruction files' },
  // 'task' is deliberately absent FROM THE TABS. The Tasks rail item owns that
  // word, and one noun meaning two things on two surfaces is the collision this
  // pass removes. Task rows are still browsed, searched and counted — see
  // BROWSE_SOURCES and SOURCE_LABELS below, which is why those lists exist
  // separately from this one.
  { id: 'paste', label: 'Pasted text' },
  { id: 'history', label: 'Commands' },
  { id: 'diary', label: 'Diary' },
];

/**
 * Every primitive source "Everything" pulls from.
 *
 * Kept apart from SOURCE_TABS because a source can be browsable without owning
 * a tab. Building this list from the tabs meant that dropping the Tasks tab
 * also dropped task rows out of Everything — the rows vanished from the product
 * because a label was renamed.
 */
const BROWSE_SOURCES: readonly SourceType[] = [
  'plan', 'claude_md', 'task', 'paste', 'history', 'diary',
];

/** Display name per source, including the ones with no tab of their own. */
const SOURCE_LABELS: Record<string, string> = {
  plan: 'Plans',
  claude_md: 'Instruction files',
  task: 'Tasks',
  paste: 'Pasted text',
  history: 'Commands',
  diary: 'Diary',
};

/** Source-types whose rows carry a meaningful per-tool tag (extra.tool). */
const TOOL_FILTERABLE: ReadonlySet<SourceType | 'all'> = new Set(['plan', 'claude_md', 'task']);

/** Properly pluralize a source-type for the search placeholder. */
function pluralizeSource(t: SourceType | 'all'): string {
  switch (t) {
    case 'session':   return 'sessions';
    case 'plan':      return 'plans';
    case 'task':      return 'tasks';
    case 'claude_md': return 'instruction files';
    case 'paste':     return 'pastes';
    case 'history':   return 'commands';
    case 'diary':     return 'diary entries';
    default:          return 'everything';
  }
}

// ── Memory-type presentation ─────────────────────────────────────
// The classifier bakes `…:<type>:imp<N>` into chunk_type. We surface it as a
// colored chip so the highest-signal memories (decisions, milestones) read at a
// glance — never color alone, always the label too.
type MemoryKind = 'decision' | 'preference' | 'milestone' | 'problem' | 'discovery';
const KIND_META: Record<MemoryKind, { label: string; color: string; surf: string }> = {
  decision:   { label: 'Decision',   color: 'var(--cr-brand-500)', surf: 'var(--cr-brand-surf)' },
  milestone:  { label: 'Milestone',  color: 'var(--cr-ok-500)',    surf: 'var(--cr-ok-surf)' },
  problem:    { label: 'Problem',     color: 'var(--cr-err-500)',   surf: 'var(--cr-err-surf)' },
  preference: { label: 'Preference', color: 'var(--cr-info-500)',  surf: 'var(--cr-info-surf)' },
  discovery:  { label: 'Discovery',  color: 'var(--cr-warn-500)',  surf: 'var(--cr-warn-surf)' },
};

/** Parse `assistant:decision:imp5` → { kind, imp }. */
function parseKind(chunkType?: string): { kind: MemoryKind; imp: number } | null {
  if (!chunkType) return null;
  const m = chunkType.match(/:(\w+):imp([0-9])/);
  if (!m) return null;
  const kind = m[1] as MemoryKind;
  if (!(kind in KIND_META)) return null;
  return { kind, imp: Number(m[2]) };
}

function MemoryTypeChip({ chunkType }: { chunkType?: string }) {
  const parsed = parseKind(chunkType);
  if (!parsed) return null;
  const meta = KIND_META[parsed.kind];
  return <span className="cr-chip" data-size="sm" title={`Importance ${parsed.imp} of 5`} style={{ color: meta.color, background: meta.surf }}>{meta.label}</span>;
}

interface MemoryExplorerProps {
  onSessionClick?: (sessionId: string) => void;
  toolFilter?: string;
  projectFilter?: string | null;
  /** Resolved filesystem path for the selected project. Memory search/browse
   *  scope on project_path (a substring), not the project_id the sidebar holds. */
  projectPathFilter?: string | null;
}

type SessionToolFilter = 'all' | 'claude' | 'opencode' | 'codex' | 'agy' | 'cursor' | 'hermes' | 'pi';

/** A list row: a browsed metadata row, or a search hit carrying its chunkType. */
type DisplayRow = MemoryMetadataRow & { chunkType?: string; snippet?: string };

function readItemTool(item: { source_type: string; extra_json?: string }): string {
  if (!TOOL_FILTERABLE.has(item.source_type as any)) return '';
  try {
    const t = JSON.parse(item.extra_json || '{}').tool;
    if (t) return t;
  } catch { /* fall through */ }
  return 'claude';
}

export default function MemoryExplorer({ onSessionClick, toolFilter = 'all', projectFilter = null, projectPathFilter = null }: MemoryExplorerProps) {
  const [activeType, setActiveType] = useState<SourceType | 'all'>('all');
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<MemoryMetadataRow[]>([]);
  const [searchResults, setSearchResults] = useState<MemorySearchResult[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState<MemoryStatus | null>(null);
  const [reindexing, setReindexing] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const sessionTool = (toolFilter || 'all') as SessionToolFilter;
  const errMsg = (e: unknown, verb: string) => `Couldn't ${verb}${e instanceof Error ? `: ${e.message}` : '. Try again.'}`;

  useEffect(() => {
    getMemoryStatus().then(setStatus).catch(console.error);
  }, []);

  // The server scopes memory by project_path SUBSTRING (see store.searchFTS),
  // so browse — which has no server-side project param — is scoped here on the
  // fetched rows' project_path. Search passes the path substring to the server.
  const scopeToProject = (rows: MemoryMetadataRow[]) =>
    projectPathFilter ? rows.filter(r => (r.project_path || '').includes(projectPathFilter)) : rows;

  useEffect(() => {
    if (activeType !== 'all' && query === '') {
      setLoading(true); setError(null);
      const limit = TOOL_FILTERABLE.has(activeType) ? 1000 : 50;
      browseMemory(activeType, limit)
        .then((rows) => setItems(scopeToProject(rows)))
        .catch((e) => setError(errMsg(e, 'load these items')))
        .finally(() => setLoading(false));
    } else if (activeType === 'all' && query === '') {
      // "Everything" browse: pull a mixed recent page across the primitive sources.
      setLoading(true); setError(null);
      Promise.all(BROWSE_SOURCES.map(t => browseMemory(t, 40).catch(() => [])))
        .then(lists => setItems(scopeToProject(lists.flat().sort((a, b) => b.mtime - a.mtime))))
        .catch((e) => setError(errMsg(e, 'load your memory')))
        .finally(() => setLoading(false));
    } else {
      setItems([]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeType, query, projectPathFilter]);

  const handleSearch = () => {
    if (!query.trim()) return;
    setLoading(true); setError(null);
    searchMemory(query, 30, activeType === 'all' ? undefined : [activeType as SourceType], projectPathFilter || undefined)
      .then(setSearchResults)
      .catch((e) => setError(errMsg(e, 'run that search')))
      .finally(() => setLoading(false));
  };

  // Re-run an active search when the project scope changes.
  useEffect(() => {
    if (query.trim()) handleSearch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectPathFilter]);

  const handleReindex = (type: SourceType) => {
    setReindexing((s) => new Set(s).add(type));
    setError(null);
    reindexMemory([type])
      .then(() => {
        getMemoryStatus().then(setStatus).catch(() => {});
        if (activeType === type) browseMemory(type).then((rows) => setItems(scopeToProject(rows))).catch(() => {});
      })
      .catch((e) => setError(errMsg(e, `re-index ${type}`)))
      .finally(() => {
        setReindexing((s) => { const next = new Set(s); next.delete(type); return next; });
      });
  };

  const getTypeCount = (type: string, tool: SessionToolFilter) => {
    if (!status) return 0;
    if (type === 'all') {
      if (tool === 'all') return status.totalItems;
      let n = 0;
      const map = status.bySourceAndTool || {};
      for (const t of Object.keys(map)) n += map[t][tool] || 0;
      return n;
    }
    if (tool === 'all') return status.bySourceType[type]?.items || 0;
    return status.bySourceAndTool?.[type]?.[tool] || 0;
  };

  const visibleSourceTabs = useMemo(() => {
    if (sessionTool === 'all') return SOURCE_TABS;
    return SOURCE_TABS.filter(t => t.id === 'all' || getTypeCount(t.id, sessionTool) > 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionTool, status]);

  useEffect(() => {
    if (sessionTool === 'all') return;
    const stillVisible = visibleSourceTabs.some(t => t.id === activeType);
    if (!stillVisible) { setActiveType('all'); setSelectedId(null); }
  }, [sessionTool, visibleSourceTabs, activeType]);

  useSidebarExtrasRegister(() => ([{
    heading: 'Type',
    rows: visibleSourceTabs.map(t => ({
      id: `memory-type-${t.id}`,
      label: t.label,
      count: getTypeCount(t.id, sessionTool),
      on: activeType === t.id,
      onClick: () => { setActiveType(t.id as SourceType | 'all'); setSearchResults([]); setSelectedId(null); },
      testId: `memory-type-${t.id}`,
    })),
  }]), [visibleSourceTabs, activeType, sessionTool, status]);

  const rawDisplayedItems: DisplayRow[] = query
    ? searchResults.map((r) => ({
        id: r.itemId,
        source_type: r.sourceType,
        title: r.title,
        content_preview: r.matchedChunks?.[0]?.text || r.text,
        mtime: r.mtime,
        project_path: r.projectPath,
        file_path: r.filePath,
        indexed_at: 0,
        extra_json: '{}',
        chunkType: r.chunkType,
        snippet: r.matchedChunks?.[0]?.text || r.text,
      }))
    : items;

  const isToolFilterable = TOOL_FILTERABLE.has(activeType);
  const filteredItems =
    isToolFilterable && sessionTool !== 'all'
      ? rawDisplayedItems.filter(it => readItemTool(it) === sessionTool)
      : rawDisplayedItems;
  // Search keeps the order of relevance. A list to browse starts with the newest.
  const displayedItems = query ? filteredItems : [...filteredItems].sort((a, b) => b.mtime - a.mtime);

  // A connected item can live outside the currently-browsed list, so opening
  // one fetches it directly and holds it as an override keyed by id.
  const [detailOverride, setDetailOverride] = useState<MemoryMetadataRow | null>(null);
  const selectedItem =
    displayedItems.find((i) => i.id === selectedId) ||
    (detailOverride && detailOverride.id === selectedId ? detailOverride : undefined);
  const openConnectedItem = (sourceType: string, id: string) => {
    setSelectedId(id);
    getMemoryItem(sourceType, id).then(setDetailOverride).catch(console.error);
  };

  const pick = (id: SourceType | 'all') => { setActiveType(id); setSearchResults([]); setSelectedId(null); };

  return (
    <div data-testid="memory-explorer" className="cr-split cr-notes" data-has-selection={selectedId ? 'true' : undefined}>
        <div className="cr-split-list">
          <form className="cr-notes-search" onSubmit={(e) => { e.preventDefault(); handleSearch(); }}>
            <Input
              icon="search"
              type="search"
              aria-label="Search notes and memory"
              placeholder={`Search ${activeType === 'all' ? 'notes and memory' : pluralizeSource(activeType)}`}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onClear={() => { setQuery(''); setSearchResults([]); }}
            />
            <Button type="submit" variant="primary" disabled={!query.trim() || loading}>Search</Button>
          </form>
          <div className="cr-notes-types cr-mobile-only">
            <Tabs
              label="Kind"
              value={activeType}
              onChange={(id) => pick(id as SourceType | 'all')}
              options={visibleSourceTabs.map((t) => ({ value: t.id, label: `${t.label} ${getTypeCount(t.id, sessionTool).toLocaleString()}` }))}
            />
          </div>

          {error && (
            <div role="alert" className="cr-bar" data-tone="err">
              <span>{error}</span>
              <Button size="sm" onClick={() => setError(null)}>Dismiss</Button>
            </div>
          )}
          {query && searchResults.length > 0 && (
            <p className="cr-conv-note">{searchResults.length} result{searchResults.length === 1 ? '' : 's'} for “{query}”</p>
          )}
          {loading && displayedItems.length === 0 ? (
            <p role="status" className="cr-conv-note">Loading…</p>
          ) : displayedItems.length === 0 ? (
            <div className="cr-empty cr-conv-empty">
              {query
                ? <><h3>Nothing found</h3><p>Press Search, or use fewer words.</p></>
                : <><h3>Nothing here yet</h3><p>Plans, instruction files and notes come here when your computer syncs.</p></>}
            </div>
          ) : (
            displayedItems.map((item) => {
              const tool = readItemTool(item);
              return (
                <div
                  key={`${item.source_type}:${item.id}`}
                  {...pressableProps(() => setSelectedId(item.id))}
                  className="cr-conv-row"
                  aria-current={selectedId === item.id}
                >
                  <div className="cr-conv-title">{item.title || <span className="cr-conv-title-faded">Untitled</span>}</div>
                  <time className="cr-conv-time">{new Date(item.mtime).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}</time>
                  <div className="cr-conv-meta">
                    <span>{SOURCE_LABELS[item.source_type]?.replace(/s$/, '') ?? item.source_type}</span>
                    {tool ? <ToolBadge tool={tool} size="sm" /> : null}
                    <MemoryTypeChip chunkType={item.chunkType} />
                    {item.project_path && <span className="cr-conv-meta-path">{item.project_path.split('/').pop()}</span>}
                  </div>
                  <p className="cr-notes-text">{item.content_preview}</p>
                </div>
              );
            })
          )}
          {activeType !== 'all' && (
            <div className="cr-conv-footer">
              <span>{getTypeCount(activeType, sessionTool).toLocaleString()} stored</span>
              <button type="button" className="cr-link" onClick={() => handleReindex(activeType as SourceType)} disabled={reindexing.has(activeType as SourceType)}>
                {reindexing.has(activeType as SourceType) ? 'Reading again…' : 'Read again'}
              </button>
            </div>
          )}
        </div>

        <div className="cr-split-detail">
          {selectedItem ? (
            <>
              <button type="button" className="cr-mobile-only cr-split-back" onClick={() => setSelectedId(null)} aria-label="Back to list">
                <Icon name="chevronLeft" size={14} /> Back
              </button>
              <MemoryDetail item={selectedItem} onSessionClick={onSessionClick} onOpenItem={openConnectedItem} />
            </>
          ) : (
            <p className="cr-pick">Choose an item to read it here.</p>
          )}
        </div>
    </div>
  );
}

export function MemoryDetail({ item, onSessionClick, onOpenItem }: { item: MemoryMetadataRow & { chunkType?: string }; onSessionClick?: (id: string) => void; onOpenItem?: (sourceType: string, id: string) => void }) {
  const [links, setLinks] = useState<MemoryLinkRow[]>([]);
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setLinks([]);
    setContent(null);
    setLoading(true);
    Promise.all([
      getMemoryLinks(item.source_type, item.id).then(setLinks).catch(console.error),
      getMemoryItemContent(item.source_type, item.id).then(setContent).catch(console.error),
    ]).finally(() => setLoading(false));
  }, [item.id, item.source_type]);

  const displayContent = content || item.content_preview;
  const MAX_RENDER_CHARS = 200_000;
  const contentTooLarge = !!displayContent && displayContent.length > MAX_RENDER_CHARS;
  const safeContent = contentTooLarge ? displayContent!.slice(0, MAX_RENDER_CHARS) : displayContent;

  return (
    <article className="cr-note-item">

      <h2>{item.title || 'Untitled'}</h2>
      <p className="cr-note-facts">
        <span>{SOURCE_LABELS[item.source_type]?.replace(/s$/, '') ?? item.source_type}</span>
        <MemoryTypeChip chunkType={item.chunkType} />
        {item.project_path && <span>{item.project_path.split('/').pop()}</span>}
        <span>{new Date(item.mtime).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</span>
        {item.file_path && <span title={item.file_path}>{item.file_path.split('/').slice(-2).join('/')}</span>}
      </p>

      {links.length > 0 && (
        <div style={{ marginBottom: 28 }}>
          <Schedule
            caption="Linked items"
            cols={[{ key: 'link', kind: 'pn' }]}
            rows={links.map((link) => {
              const isTarget = link.source_id === item.id;
              const otherId = isTarget ? link.target_id : link.source_id;
              const otherType = isTarget ? link.target_type : link.source_type;
              const canOpen = otherType === 'session' ? !!onSessionClick : !!onOpenItem;
              return {
                id: String(link.id),
                onSelect: canOpen ? () => (otherType === 'session' ? onSessionClick!(otherId) : onOpenItem!(otherType, otherId)) : undefined,
                cells: {
                  link: (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                      <SourceBadge source={otherType as any} />
                      <span style={{ fontSize: 13, fontWeight: 500 }}>{otherId.slice(0, 20)}…</span>
                    </span>
                  ),
                },
              };
            })}
          />
        </div>
      )}

        {loading && <p role="status" className="cr-note-facts">Loading the full text…</p>}
        <div className="markdown-body cr-prose">
          {contentTooLarge ? (
            <>
              <div style={{ fontSize: 12, color: 'var(--cr-warn-500)', marginBottom: 12 }}>
                Content is {(displayContent!.length / 1_048_576).toFixed(1)} MB — showing the first {Math.round(MAX_RENDER_CHARS / 1024)} KB as plain text.
              </div>
              <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 13, margin: 0 }}>{safeContent}</pre>
            </>
          ) : (
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              components={{
                code({ className, children, ...props }) {
                  const match = /language-(\w+)/.exec(className || '');
                  if (match && String(children).includes('\n')) {
                    return (
                      <SyntaxHighlighter language={match[1]} style={vscDarkPlus} customStyle={{ margin: '1rem 0', borderRadius: 'var(--cr-radius-sm)', fontSize: '12px' }}>
                        {String(children).replace(/\n$/, '')}
                      </SyntaxHighlighter>
                    );
                  }
                  return <code style={{ background: 'var(--cr-ink-2)', padding: '2px 4px', borderRadius: 'var(--cr-radius-sm)', fontSize: '0.9em' }} {...props}>{children}</code>;
                },
                h1: ({ children }) => <h3>{children}</h3>,
                h2: ({ children }) => <h3>{children}</h3>,
              }}
            >
              {safeContent}
            </ReactMarkdown>
          )}
        </div>

      {item.source_type === 'session' && onSessionClick && (
        <Button variant="primary" onClick={() => onSessionClick(item.id)}>Open the conversation</Button>
      )}
    </article>
  );
}
