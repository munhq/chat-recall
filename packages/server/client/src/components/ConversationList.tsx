import React, { useEffect, useMemo, useRef, useState } from 'react';
import { SegmentedControl } from './primitives';
import { TOOL_MAP } from '../services/tools';
import type { SessionInfo, SessionOutcomeBadgeResponse } from '../services/api';
import { getSessionOutcomeBadge } from '../services/api';
import { stripInjectedBanners, summaryTitle } from '../utils/clean';

/** The conversations, newest first, in groups by day or by project. */
interface ConversationListProps {
  results: SessionInfo[];
  selected: string | null;
  onSelect: (id: string) => void;
  sort: string;
  setSort: (s: string) => void;
  /** Pagination — when these are set, the list shows a sticky footer with
   *  progress and a "load more" trigger that fires `onLoadMore` either
   *  on scroll-near-bottom or click. Omit for the search-results case
   *  where the server returns one batch. */
  hasMore?: boolean;
  loadingMore?: boolean;
  total?: number;
  onLoadMore?: () => void | Promise<void>;
  /** Optional: pass true while the initial page is loading so we can
   *  render shimmer skeletons instead of an empty list. */
  loading?: boolean;
  /** Free plan: the server searched only this many trailing days. Null/absent
   *  when the search was unwindowed — nothing is said then. */
  windowDays?: number | null;
  /** Free plan: matching results OUTSIDE the window (stored and locked).
   *  Null when the server did not attach the count; 0 when everything matched
   *  inside the window. */
  lockedOlder?: number | null;
  /** Where the "unlock" offer goes (the account/plans view). */
  onUnlock?: () => void;
}

export default function ConversationList({
  results,
  selected,
  onSelect,
  sort,
  setSort,
  hasMore,
  loadingMore,
  total,
  onLoadMore,
  loading,
  windowDays,
  lockedOlder,
  onUnlock,
}: ConversationListProps) {
  // Search results carry a relevance `score`; recent listings don't.
  const isSearch = results.some((r) => (r as any).score !== undefined);
  const effectiveSort = !isSearch && sort === 'rel' ? 'recent' : sort;

  const sortedResults = useMemo(() => {
    if (effectiveSort === 'rel') {
      return [...results].sort(
        (a, b) => ((b as any).score ?? 0) - ((a as any).score ?? 0),
      );
    }
    if (effectiveSort === 'project') {
      return [...results].sort((a, b) => {
        const pa = (a.projectPath || '~~').split('/').pop() || '~~';
        const pb = (b.projectPath || '~~').split('/').pop() || '~~';
        return pa.localeCompare(pb) || (new Date(b.modified).getTime() - new Date(a.modified).getTime());
      });
    }
    return [...results].sort(
      (a, b) => new Date(b.modified).getTime() - new Date(a.modified).getTime(),
    );
  }, [results, effectiveSort]);

  // Group by date (browse), by project (cross-project browser), or flat (relevance).
  const groupedRaw =
    effectiveSort === 'rel'
      ? [{ label: 'Best match first', items: sortedResults }]
      : effectiveSort === 'project'
        ? groupByProject(sortedResults)
        : groupByDate(sortedResults);

  // Collapse adjacent template-runs. A PR-bot pushes the same first
  // prompt against the same project many times in rapid succession;
  // showing 150 identical-looking rows is noise. Adjacent rows with
  // (same project, same first 80 chars of first-prompt, within the
  // same date group) collapse into one representative row that
  // displays a "(N runs)" badge.
  const grouped = useMemo(() => groupedRaw.map(g => ({
    label: g.label,
    items: collapseAdjacentRuns(g.items),
  })), [groupedRaw]);

  return (
    <section className="cr-conv-list" aria-label="Conversations">
      <div className="cr-conv-head">
        <h2>
          {isSearch ? 'Results' : 'Conversations'}
          <small>{total != null && total !== results.length ? `${results.length} of ${total}` : results.length}</small>
        </h2>
        <SegmentedControl
          size="sm"
          label="Order"
          options={[
            ...(isSearch ? [{ value: 'rel', label: 'Best match' }] : []),
            { value: 'recent', label: 'Newest' },
            { value: 'project', label: 'Project' },
          ]}
          value={effectiveSort}
          onChange={setSort}
        />
      </div>

      <div className="cr-conv-scroll" data-testid={isSearch ? 'search-results' : 'recent-sessions'}>
        {/* One message for the list: the same failure on each row would hide the rows. */}
        {results.filter((r) => r.summaryError && !r.summary && !r.userTitle && !r.toolTitle).length >= 3 && (
          <p className="cr-conv-note" data-testid="summary-unavailable" title={results.find((r) => r.summaryError)?.summaryError?.error || ''}>
            Titles show the first prompt, because no summary provider answers. Set one in Settings.
          </p>
        )}

        {/* Loading skeletons — shown when the first page is in flight and
            we have no rows yet. Once any rows arrive, they replace the
            skeletons entirely so we don't double-show. */}
        {loading && results.length === 0 && <SkeletonRows count={6} />}

        {!loading && results.length === 0 && (
          <div className="cr-empty cr-conv-empty">
            <h3>No conversations found</h3>
            <p>Use fewer words, or choose another tool or project.</p>
          </div>
        )}

        {grouped.map((group) => (
          <React.Fragment key={group.label}>
            <h3 className="cr-conv-divider">{group.label}</h3>
            {group.items.map((r) => (
              <ResultRow key={r.sessionId} r={r} on={selected === r.sessionId} onClick={() => onSelect(r.sessionId)} />
            ))}
          </React.Fragment>
        ))}

        {/* An empty result of a limited search needs this most, so it does not depend on the rows. */}
        {windowDays != null && (
          <p className="cr-conv-note" data-testid="search-window-note">
            Searched your last {windowDays} day{windowDays === 1 ? '' : 's'}.{' '}
            {lockedOlder != null && lockedOlder > 0
              ? `${lockedOlder} older result${lockedOlder === 1 ? ' is' : 's are'} stored and locked.`
              : lockedOlder === 0
                ? ''
                : 'Older history is stored and locked.'}
            {onUnlock && (lockedOlder == null || lockedOlder > 0) && (
              <> <button type="button" className="cr-link" onClick={onUnlock} data-testid="search-window-unlock">Unlock your full history</button></>
            )}
          </p>
        )}

        {/* Pagination sentinel — fires onLoadMore when scrolled near the
            bottom. Invisible when collapsed; the footer below is the
            visible UI. */}
        {onLoadMore && hasMore !== undefined && results.length > 0 && (
          <LoadMoreSentinel
            hasMore={!!hasMore}
            loading={!!loadingMore}
            onLoadMore={onLoadMore}
          />
        )}
      </div>

      {onLoadMore && hasMore !== undefined && (
        <PaginationFooter
          loaded={results.length}
          total={total}
          hasMore={!!hasMore}
          loading={!!loadingMore}
          onLoadMore={onLoadMore}
        />
      )}
    </section>
  );
}

/* ────────────────────────────── Result row ────────────────────────────── */

/* Tool color + label come from the central tools module (services/tools.ts).
 * Adding a tool there automatically gets a rail color + row label here. */
function toolColor(tool: string): string {
  return (TOOL_MAP as Record<string, { color: string }>)[tool]?.color ?? 'var(--cr-line-2)';
}
function toolLabel(tool: string): string {
  return (TOOL_MAP as Record<string, { label: string }>)[tool]?.label ?? tool;
}

/** The kind of a search hit that is no conversation. */
const SOURCE_LABEL: Record<string, string> = {
  paste: 'Pasted text', plan: 'Plan', task: 'Task', claude_md: 'Instruction file', history: 'Command', diary: 'Diary',
};

function ResultRow({ r, on, onClick }: { r: SessionInfo; on: boolean; onClick: () => void }) {
  const tool = r.tool || 'claude';
  const timeStr = formatTime(r.modified);
  const path = formatProject(r);

  // Title precedence: user-assigned name (Claude /rename) > the tool's own
  // native title (Claude ai-title, OpenCode title) > AI summary > first prompt.
  const userTitle = r.userTitle?.trim() || '';
  const toolTitle = r.toolTitle?.trim() || '';
  const hasSummary = !!r.summary;
  const rawFirstPrompt = stripInjectedBanners(r.firstPrompt || '').trim();
  const titleText = userTitle
    ? userTitle.slice(0, 220)
    : toolTitle
      ? toolTitle.slice(0, 220)
      : hasSummary
        ? summaryTitle(r.summary!, 200)
        : rawFirstPrompt.slice(0, 220);

  // Search-only: render every matched chunk (up to a small cap), each
  // windowed around the first query-term hit and with the query terms
  // highlighted. The user sees WHERE the term appears, not just one snippet.
  const isSearchHit = r.score !== undefined && !!r.matchedChunks?.length;
  const matchSnippets = isSearchHit
    ? r.matchedChunks!.slice(0, 3).map((c) => buildMatchSnippet([c], r.query)).filter(Boolean)
    : [];
  const extraMatchCount = isSearchHit
    ? Math.max(0, (r.matchedChunks!.length) - matchSnippets.length)
    : 0;

  const sourceType = r.sourceType || 'session';

  return (
    <div
      onClick={onClick}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick();
        }
      }}
      aria-current={on}
      data-testid="session-item"
      data-session-id={r.sessionId}
      className="cr-conv-row"
    >
      <div className="cr-conv-title">
        {titleText
          ? <span className={(hasSummary || userTitle || toolTitle) ? undefined : 'cr-conv-title-faded'} title={titleText}>{titleText}</span>
          : <span className="cr-conv-title-faded">No text recorded</span>}
      </div>
      <time className="cr-conv-time" dateTime={r.modified}>{formatTime(r.modified)}</time>
      <div className="cr-conv-meta">
        <span className="cr-conv-meta-path" title={fullProjectLabel(r)}>{formatProject(r)}</span>
        {sourceType === 'session' ? (
          <span className="cr-conv-meta-tool"><i className="cr-dot" style={{ '--cr-dot': toolColor(tool) } as React.CSSProperties} />{toolLabel(tool)}</span>
        ) : (
          <span className="cr-chip" data-size="sm" data-kind="brand" data-testid="source-badge">{SOURCE_LABEL[sourceType] ?? sourceType}</span>
        )}
        {/* The list answer holds the outcome of each row. A search answer does not, so its rows ask for it. */}
        {r.outcome
          ? <Status status={r.outcome.status} title={STATUS_TOOLTIP[r.outcome.status]} />
          : <SessionStatus sessionId={r.sessionId} />}
        {r.runCount && r.runCount > 1 && (
          <span className="cr-chip" data-size="sm" data-testid="run-count-badge" title={`${r.runCount} conversations start with the same prompt. This row opens the newest one.`}>{r.runCount} runs</span>
        )}
      </div>

      {matchSnippets.length > 0 && (
        <div className="cr-conv-snippets" data-testid="search-snippets">
          {matchSnippets.map((snip, idx) => (
            <p key={idx} data-testid="search-snippet">
              {snip!.parts.map((p, i) => (p.hit ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>))}
            </p>
          ))}
          {extraMatchCount > 0 && <small>{extraMatchCount} more match{extraMatchCount === 1 ? '' : 'es'} in this conversation</small>}
        </div>
      )}
    </div>
  );
}

/* ────────────────────────────── Status ────────────────────────────── */

const STATUS_COLOR: Record<string, string> = {
  shipped: 'var(--cr-ok-500)',
  in_progress: 'var(--cr-info-500)',
  interrupted: 'var(--cr-warn-500)',
  abandoned: 'var(--cr-err-500)',
  completed: 'var(--cr-fg-3)',
  discussion: 'var(--cr-fg-3)',
  unknown: 'var(--cr-fg-3)',
};
const STATUS_LABEL: Record<string, string> = {
  shipped: 'Shipped',
  in_progress: 'In progress',
  interrupted: 'Interrupted',
  abandoned: 'Not committed',
  completed: 'Done',
  discussion: 'Talk only',
  unknown: '',
};
const STATUS_TOOLTIP: Record<string, string> = {
  shipped: 'A commit holds the changes of this conversation.',
  in_progress: 'The conversation was active a short time ago.',
  interrupted: 'You stopped the last reply.',
  abandoned: 'Files changed, and no commit holds the changes.',
  completed: 'The conversation ended with no open file changes.',
  discussion: 'No file changed.',
};

const Status = React.forwardRef<HTMLSpanElement, { status: string; title?: string }>(({ status, title }, ref) => (
  STATUS_LABEL[status] ? (
    <span
      ref={ref}
      className="cr-conv-status"
      data-status={status}
      data-testid="outcome-badge"
      data-outcome={status}
      title={title}
      style={{ '--cr-row-status': STATUS_COLOR[status] } as React.CSSProperties}
    >
      {STATUS_LABEL[status]}
    </span>
  ) : null
));

/** The status of a row whose answer has none. The request starts when the row comes near the screen. */
function SessionStatus({ sessionId }: { sessionId: string }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [data, setData] = useState<SessionOutcomeBadgeResponse | null>(null);
  const [seen, setSeen] = useState(false);

  useEffect(() => {
    if (!ref.current) return;
    const el = ref.current;
    const obs = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            setSeen(true);
            obs.disconnect();
          }
        }
      },
      { rootMargin: '160px' },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    if (!seen || data) return;
    let cancelled = false;
    getSessionOutcomeBadge(sessionId)
      .then((d) => {
        if (!cancelled) setData(d);
      })
      .catch(() => {
        /* benign — status hidden on failure */
      });
    return () => {
      cancelled = true;
    };
  }, [seen, sessionId, data]);

  if (!data || data.label === 'unknown' || !STATUS_LABEL[data.label]) {
    // Anchor for IntersectionObserver — must stay in DOM even when there's
    // nothing to show, so the observer fires.
    return <span ref={ref} aria-hidden />;
  }

  return <Status ref={ref} status={data.label} title={data.tooltip} />;
}

/* ────────────────────────────── Skeleton loader ────────────────────────────── */

function SkeletonRows({ count }: { count: number }) {
  return (
    <>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="cr-conv-skeleton" data-testid="conversation-list-skeleton">
          <div className="cr-conv-skeleton-bar" style={{ width: `${90 - (i % 3) * 14}%` }} />
          <div className="cr-conv-skeleton-bar" style={{ width: `${46 + (i % 2) * 12}%` }} />
        </div>
      ))}
    </>
  );
}

/* ────────────────────────────── Pagination ────────────────────────────── */

function LoadMoreSentinel({
  hasMore,
  loading,
  onLoadMore,
}: {
  hasMore: boolean;
  loading: boolean;
  onLoadMore: () => void | Promise<void>;
}) {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!hasMore || loading) return;
    if (!ref.current) return;
    const el = ref.current;
    const obs = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            obs.disconnect();
            void onLoadMore();
            break;
          }
        }
      },
      { rootMargin: '480px' },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [hasMore, loading, onLoadMore]);

  return (
    <div
      ref={ref}
      data-testid="conversation-list-load-more-sentinel"
      style={{ height: 1 }}
      aria-hidden
    />
  );
}

function PaginationFooter({
  loaded,
  total,
  hasMore,
  loading,
  onLoadMore,
}: {
  loaded: number;
  total?: number;
  hasMore: boolean;
  loading: boolean;
  onLoadMore: () => void | Promise<void>;
}) {
  return (
    <div className="cr-conv-footer" data-testid="conversation-list-footer">
      <span>{loading ? 'Loading…' : total != null ? `${loaded} of ${total}` : `${loaded}`}</span>
      {hasMore && (
        <button type="button" className="cr-link" disabled={loading} onClick={() => { if (!loading) void onLoadMore(); }} data-testid="conversation-list-load-more-button">
          Show more
        </button>
      )}
    </div>
  );
}

/* ────────────────────────────── Helpers ────────────────────────────── */

function formatPath(path: string): string {
  if (!path) return '~';
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length >= 2) return parts.slice(-2).join('/');
  return parts[0] || path;
}

/**
 * Display label for a session's project. Prefers the logical, cleartext
 * `projectId` (e.g. `git:github.com/me/repo`) over `projectPath`, which on the
 * SaaS is a privacy hash that would render as meaningless characters. Falls
 * back to the path for legacy rows that have no project_id.
 *
 * When the project_id is a git remote (multiple local checkouts can share
 * one repo — e.g. `poly/` and `trading/` both point to `trading-bots`),
 * append the local checkout folder basename from `projectPath` so the row
 * tells you WHICH checkout the session ran in.
 */
function formatProject(r: SessionInfo): string {
  const id = r.projectId;
  if (id) {
    if (id.startsWith('git:')) {
      const segs = id.slice(4).split('/').filter(Boolean);
      const repoLabel = segs.slice(-2).join('/') || id.slice(4);
      const folder = r.projectPath ? r.projectPath.replace(/\\/g, '/').split('/').filter(Boolean).pop() : '';
      return folder ? `${repoLabel}/${folder}` : repoLabel;
    }
    if (id.startsWith('path:')) {
      const segs = id.slice(5).replace(/\\/g, '/').split('/').filter(Boolean);
      return segs[segs.length - 1] || id.slice(5);
    }
    return id;
  }
  return formatPath(r.projectPath);
}

/**
 * The full, human-readable project label for the hover tooltip — the display
 * label (formatProject) is trimmed to repo/folder and ellipsized, so hovering
 * should reveal everything. Prefers the real filesystem path; when that's a
 * SaaS privacy hash (no slash), falls back to the cleartext project id. Shows
 * both when they add information.
 */
function fullProjectLabel(r: SessionInfo): string {
  const path = r.projectPath || '';
  const id = r.projectId || '';
  const pathIsReal = path.includes('/');
  if (id && pathIsReal && !path.startsWith(id) && !id.endsWith(path)) return `${id} — ${path}`;
  if (pathIsReal) return path;
  return id || path || 'No project';
}

// Search-only helpers ----------------------------------------------------

function buildMatchSnippet(
  chunks: Array<{ chunkType: string; text: string; score: number }>,
  query?: string,
): { parts: Array<{ text: string; hit: boolean }> } | null {
  if (!chunks.length) return null;
  const best = chunks[0];
  const text = best.text.replace(/\s+/g, ' ').trim();
  if (!text) return null;

  const terms = (query || '')
    .split(/\s+/)
    .map((t) => t.replace(/[^\p{L}\p{N}_-]/gu, ''))
    .filter((t) => t.length >= 2);

  const WINDOW = 220;
  let window = text.slice(0, WINDOW);
  if (terms.length) {
    const lower = text.toLowerCase();
    let firstHit = -1;
    for (const t of terms) {
      const i = lower.indexOf(t.toLowerCase());
      if (i !== -1 && (firstHit === -1 || i < firstHit)) firstHit = i;
    }
    if (firstHit !== -1) {
      const start = Math.max(0, firstHit - 60);
      const end = Math.min(text.length, start + WINDOW);
      window = (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
    } else if (text.length > WINDOW) {
      window = text.slice(0, WINDOW) + '…';
    }
  } else if (text.length > WINDOW) {
    window = text.slice(0, WINDOW) + '…';
  }

  if (!terms.length) return { parts: [{ text: window, hit: false }] };

  // Highlight every occurrence of any term (case-insensitive).
  const escaped = terms
    .sort((a, b) => b.length - a.length)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(${escaped.join('|')})`, 'gi');
  const parts: Array<{ text: string; hit: boolean }> = [];
  let last = 0;
  for (const m of window.matchAll(re)) {
    const i = m.index ?? 0;
    if (i > last) parts.push({ text: window.slice(last, i), hit: false });
    parts.push({ text: m[0], hit: true });
    last = i + m[0].length;
  }
  if (last < window.length) parts.push({ text: window.slice(last), hit: false });
  return { parts };
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins} min`;
  if (diffHours < 24) return `${diffHours} h`;
  if (diffDays < 7) return d.toLocaleDateString(undefined, { weekday: 'short' });
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/**
 * Collapse adjacent rows that look like repeated runs of the same template.
 *
 * Use case: PR-bot worktree sessions — your bot fires N=10-150 Claude
 * sessions per PR with an identical first prompt
 * ("User requested: You are addressing review comments on …#393…").
 * Each is a real distinct conversation but listing them all clogs the
 * feed.
 *
 * Heuristic: two adjacent rows collapse when
 *   - same projectPath
 *   - same first 80 chars of the cleaned first-prompt (so the bot's
 *     templated opener counts; user-edited follow-ups don't collapse)
 *   - mtime within 24h of the head of the run
 *
 * The first member of the run is returned with `runCount` set to the
 * group size and `runMemberIds` carrying every member's sessionId so
 * an "Expand N runs" affordance can later list them. Subsequent
 * members are dropped from the list.
 */
function collapseAdjacentRuns(items: SessionInfo[]): SessionInfo[] {
  if (items.length < 2) return items;

  // Group every row in this date bucket by (project, templated-prompt).
  // We don't require adjacency — within "Today" all PR-bot iterations
  // for a single PR collapse to one row regardless of how interleaved
  // other work was. The keeper is the most recent member (first in the
  // sorted list) so the feed still shows the latest activity timestamp.
  const sigOf = (s: SessionInfo): string => {
    const prompt = (s.firstPrompt || s.summary || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    // Group by the logical project id when present (cleartext, stable across
    // devices) and fall back to the path for legacy rows.
    const project = s.projectId || s.projectPath;
    // Empty-prompt sessions DO collapse — they're the most common
    // PR-bot pattern (templated initial prompt swallowed by Claude's
    // banner stripping). Collapsing by projectPath alone is the right
    // call here; it's exactly what the user wants for those rows.
    return `${project}::${prompt}`;
  };

  const groups = new Map<string, SessionInfo[]>();
  const order: string[] = []; // remember first-seen order so collapsed rows keep their position
  for (const item of items) {
    const sig = sigOf(item);
    if (!groups.has(sig)) {
      groups.set(sig, []);
      order.push(sig);
    }
    groups.get(sig)!.push(item);
  }

  const out: SessionInfo[] = [];
  for (const key of order) {
    const group = groups.get(key)!;
    if (group.length === 1) {
      out.push(group[0]);
    } else {
      const memberIds = group.map(g => g.sessionId);
      out.push({ ...group[0], runCount: group.length, runMemberIds: memberIds });
    }
  }
  return out;
}

// Cross-project browser: cluster sessions by project, busiest first.
function groupByProject(items: SessionInfo[]): Array<{ label: string; items: SessionInfo[] }> {
  const map = new Map<string, SessionInfo[]>();
  for (const r of items) {
    const proj = (r.projectPath || '').split('/').pop() || 'Unscoped';
    if (!map.has(proj)) map.set(proj, []);
    map.get(proj)!.push(r);
  }
  return [...map.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([name, group]) => ({ label: `${name} (${group.length})`, items: group }));
}

function groupByDate(items: SessionInfo[]): Array<{ label: string; items: SessionInfo[] }> {
  const groups: Record<string, SessionInfo[]> = {};
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today.getTime() - 86400000);
  const weekAgo = new Date(today.getTime() - 7 * 86400000);

  for (const item of items) {
    const d = new Date(item.modified);
    let label: string;
    if (d >= today) {
      label = 'Today';
    } else if (d >= yesterday) {
      label = 'Yesterday';
    } else if (d >= weekAgo) {
      label = 'This week';
    } else if (d.getFullYear() === today.getFullYear()) {
      label = d.toLocaleDateString(undefined, { month: 'long' });
    } else {
      label = d.toLocaleDateString(undefined, { year: 'numeric', month: 'long' });
    }
    if (!groups[label]) groups[label] = [];
    groups[label].push(item);
  }

  const order = ['Today', 'Yesterday', 'This week'];
  const result: Array<{ label: string; items: SessionInfo[] }> = [];
  for (const key of order) {
    if (groups[key]) {
      result.push({ label: key, items: groups[key] });
      delete groups[key];
    }
  }
  const remaining = Object.keys(groups).sort((a, b) => {
    const da = new Date(groups[a][0].modified);
    const db = new Date(groups[b][0].modified);
    return db.getTime() - da.getTime();
  });
  for (const key of remaining) {
    result.push({ label: key, items: groups[key] });
  }
  return result;
}
