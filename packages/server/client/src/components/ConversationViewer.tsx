import React, { useState, useEffect, useMemo } from 'react';
import ReactMarkdown from 'react-markdown';
import { useUrlState } from '../services/url-state';
import remarkGfm from 'remark-gfm';
import { SyntaxHighlighter, vscDarkPlus } from './CodeBlock';
import * as diff from 'diff';
import { Icon, Button, ToolBadge, Tabs, Plate } from './primitives';
import type {
  Message,
  SearchResult,
  SessionInfo,
  Subagent,
  RelatedItem,
  MemoryMetadataRow,
} from '../services/api';
import {
  getSessionRelated,
  getSessionMetadata,
  getSessionDiff,
  getSessionCommits,
  getSessionOutcome,
  getSessionSecrets,
  regenerateSummary,
  renameConversation,
  deleteConversation,
} from '../services/api';
import { stripInjectedBanners, summaryTitle } from '../utils/clean';
import { useSessionData } from '../services/session-data';
import ConversationChanges, { DiffText } from './ConversationChanges';
import ConversationOverview, { toolLabel } from './ConversationOverview';
import ConversationSecurity, { leakedSecrets } from './ConversationSecurity';
import { MemoryDetail } from './MemoryExplorer';
// ONE implementation of the resume command, shared with the CLI and the MCP
// server. This file used to carry its own copy, and the two could drift.
import { resumeCommandFor } from '@chat-recall/engine/core/resume-command.js';

type ViewMode = 'metrics' | 'summary' | 'full' | 'diff' | 'plans' | 'related' | 'security';
/** Views that older links name, with the view that shows their content now. */
const MOVED: Record<string, ViewMode> = { insights: 'metrics', outcome: 'metrics', firstPrompt: 'full', trace: 'full', commits: 'diff' };
const VIEWS = ['metrics', 'summary', 'full', 'diff', 'plans', 'related', 'security'];
type MessageFilter = 'all' | 'user' | 'assistant' | 'thinking' | 'tools' | 'edits';

interface ConversationViewerProps {
  /** True total on the server (may exceed messages.length when paginated). */
  totalMessages?: number;
  hasMoreMessages?: boolean;
  /** Load ONE more page. */
  onLoadMoreMessages?: () => void;
  /** Page to the END of the session. Whole-session views need this: with a
   *  single page loaded, the last message on screen is not the last message
   *  of the session, and every count derived from it covers the window only. */
  onLoadAllMessages?: () => void;
  loadingMoreMessages?: boolean;
  /** Incremented by the parent on EVERY selection — even re-selecting the
   *  same session. Forces a refetch so a long-lived tab can never serve
   *  hours-old in-memory messages for a session whose data has changed. */
  selectionNonce?: number;
  sessionId: string | null;
  messages: Message[];
  subagents?: Subagent[];
  loading: boolean;
  onClose: () => void;
  onLoadFull: () => void;
  searchResult: SearchResult | null;
  /** The search query that surfaced this session, so the transcript can
   *  highlight the literal term occurrences (keyword matches). */
  query?: string;
  sessionInfo: SessionInfo | null;
  /**
   * Optional hint from the caller about which tab to land on.
   * Activity → 'diff' (the user just clicked a row of file edits);
   * Search → undefined (defaults to 'full' = the chat itself).
   */
  initialTab?: string;
  /** A transcript line to show first, for example the line that holds a secret. */
  initialLine?: number;
  /** Open the top-level Security dashboard scoped to this conversation's leaked
   *  secrets so they can be rotated/dismissed. */
  onManageSecurity?: () => void;
  /** Open another session by id (Related tab → sibling sessions). */
  onOpenSession?: (id: string) => void;
  /** Open a related memory item by (sourceType, id) — Related tab links/plans. */
  onOpenItem?: (sourceType: string, id: string) => void;
}

// Map a search hit's top matched snippet back to the transcript message that
// contains it, so opening a result jumps to those exact lines (not the
// Overview). Whitespace-normalized substring match; tries each matched chunk
// best-score-first and returns the first message line that contains one.
function normalizeForMatch(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').trim();
}
function findMatchedLine(messages: Message[], chunks: Array<{ text: string }>): number | null {
  const haystack = messages.map((m) => ({ line: m.line, norm: m.content ? normalizeForMatch(m.content) : '' }));
  for (const c of chunks) {
    const needle = normalizeForMatch(c.text || '').slice(0, 60);
    if (needle.length < 12) continue;
    const hit = haystack.find((m) => m.norm && m.norm.includes(needle));
    if (hit) return hit.line;
  }
  return null;
}

// Highlight literal query-term occurrences in a transcript message. Returns a
// react-markdown rehype plugin (or null when there's nothing to mark) that walks
// the rendered HTML tree and wraps matches in <mark class="cr-hl">. It runs on
// the HAST (post-markdown) tree — never the raw source — so it can't corrupt
// markdown, and it skips `code`/`pre` so code stays verbatim. Literal terms
// only: a pure-semantic hit with no literal occurrence simply gets no marks
// (the jump-to-matched-line already lands the reader on the relevant message).
function makeTermHighlighter(query: string | undefined) {
  const terms = (query || '').split(/\s+/).filter((t) => t.length >= 2);
  if (!terms.length) return null;
  const escaped = terms.sort((a, b) => b.length - a.length).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(${escaped.join('|')})`, 'gi');
  // react-markdown rehypePlugins entry: a plugin () => transformer(tree).
  return () => (tree: any) => {
    const visit = (node: any) => {
      if (!node || !Array.isArray(node.children)) return;
      const out: any[] = [];
      for (const child of node.children) {
        if (child.type === 'element') {
          if (child.tagName !== 'code' && child.tagName !== 'pre') visit(child);
          out.push(child);
          continue;
        }
        if (child.type !== 'text') { out.push(child); continue; }
        const v: string = child.value;
        re.lastIndex = 0;
        if (!re.test(v)) { out.push(child); continue; }
        re.lastIndex = 0;
        let last = 0; let m: RegExpExecArray | null;
        while ((m = re.exec(v)) !== null) {
          if (m.index > last) out.push({ type: 'text', value: v.slice(last, m.index) });
          out.push({ type: 'element', tagName: 'mark', properties: { className: ['cr-hl'] }, children: [{ type: 'text', value: m[0] }] });
          last = m.index + m[0].length;
          if (m.index === re.lastIndex) re.lastIndex++; // guard against zero-width
        }
        if (last < v.length) out.push({ type: 'text', value: v.slice(last) });
      }
      node.children = out;
    };
    visit(tree);
  };
}

export default function ConversationViewer({
  sessionId,
  selectionNonce,
  totalMessages,
  hasMoreMessages,
  onLoadMoreMessages,
  onLoadAllMessages,
  loadingMoreMessages,
  messages,
  subagents = [],
  loading,
  onClose,
  onLoadFull,
  searchResult,
  query,
  sessionInfo,
  initialTab,
  initialLine,
  onManageSecurity,
  onOpenSession,
  onOpenItem,
}: ConversationViewerProps) {
  // The view is in the address (?tab=), so a link can open one part of a session.
  const [viewModeRaw, setViewModeRaw] = useUrlState('tab', 'metrics', {
    valid: (v) => VIEWS.includes(v) || v in MOVED,
    clearOnUnmount: true,
  });
  const viewMode = MOVED[viewModeRaw] ?? (viewModeRaw as ViewMode);
  const setViewMode = setViewModeRaw as (v: ViewMode) => void;

  // When the caller hints at a tab (Activity → diff, Security → security),
  // that explicit intent wins over whatever the URL had.
  useEffect(() => {
    if (initialTab) setViewMode(initialTab as ViewMode);
  }, [sessionId, initialTab]); // eslint-disable-line react-hooks/exhaustive-deps
  const [filter, setFilter] = useState<MessageFilter>('all');
  /** With this, the transcript shows only the calls of one tool. */
  const [toolName, setToolName] = useState<string | null>(null);
  // Line to scroll to + flash in the transcript (set when a Session-arc bar is
  // clicked, so it jumps to that exact prompt).
  const [scrollToLine, setScrollToLine] = useState<number | null>(null);
  useEffect(() => {
    if (!sessionId || initialLine === undefined) return;
    setFilter('all');
    setToolName(null);
    setScrollToLine(initialLine);
    if (messages.length === 0) onLoadFull();
  }, [sessionId, initialLine]); // eslint-disable-line react-hooks/exhaustive-deps -- runs for a new target line only
  // When a target line is set and the transcript is showing, scroll to that
  // message and let it flash. Messages may still be streaming in, so retry
  // briefly until the element exists.
  useEffect(() => {
    if (viewMode !== 'full' || scrollToLine == null) return;
    let tries = 0;
    const t = setInterval(() => {
      const el = document.querySelector(`[data-line="${scrollToLine}"]`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        clearInterval(t);
        setTimeout(() => setScrollToLine(null), 2600);
      } else if (++tries > 24) {
        clearInterval(t);
      }
    }, 150);
    return () => clearInterval(t);
  }, [viewMode, scrollToLine, messages.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Search → jump to the matching lines ─────────────────────────────
  // A session opened from a search hit lands on the transcript at the matched
  // lines, not the Overview. Route the tab once per selection (guarded by
  // searchJumpedNonce so later navigation is free), then scroll to the snippet
  // once the messages load. These hooks MUST sit above the early return below
  // so the hook order is stable whether or not a session is selected.
  const [pendingSearchJump, setPendingSearchJump] = useState(false);
  const searchJumpedNonce = React.useRef<number | null>(null);
  useEffect(() => {
    const chunks = searchResult?.matchedChunks;
    if (!chunks || chunks.length === 0) return;
    if (searchJumpedNonce.current === selectionNonce) return;
    searchJumpedNonce.current = selectionNonce ?? null;
    setFilter('all');
    setToolName(null);
    setViewMode('full');            // show the transcript…
    if (messages.length === 0) onLoadFull(); // …and load it if not already in
    setPendingSearchJump(true);
  }, [selectionNonce, searchResult]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!pendingSearchJump) return;
    const chunks = searchResult?.matchedChunks;
    if (!chunks || messages.length === 0) return;
    const line = findMatchedLine(messages, chunks);
    if (line != null) {
      setScrollToLine(line);
      setPendingSearchJump(false);
    } else if (!hasMoreMessages) {
      // Matched a summary/title chunk with no message line — stay at the top of
      // the transcript rather than jumping nowhere.
      setPendingSearchJump(false);
    }
  }, [pendingSearchJump, messages, searchResult, hasMoreMessages]); // eslint-disable-line react-hooks/exhaustive-deps

  const [copied, setCopied] = useState<'copied' | 'show' | null>(null);
  const [deleteState, setDeleteState] = useState<'idle' | 'confirm' | 'deleting'>('idle');
  const [deleteError, setDeleteError] = useState<string | null>(null);

  /** Delete this conversation everywhere, then leave the view — staying on a
   *  session that no longer exists would show a stale page and a 404 on reload. */
  async function handleDelete() {
    if (!sessionId) return;
    setDeleteState('deleting');
    setDeleteError(null);
    try {
      await deleteConversation(sessionId);
      onClose();
    } catch (e) {
      setDeleteState('confirm');
      setDeleteError(e instanceof Error ? e.message : 'The conversation was not deleted');
    }
  }
  /** The plan that is open in the Plans view. */
  const [openPlan, setOpenPlan] = useState<RelatedItem | null>(null);

  // The title and the tabs need the first three on every view.
  const meta = useSessionData(sessionId, selectionNonce, true, getSessionMetadata);
  const secrets = useSessionData(sessionId, selectionNonce, true, getSessionSecrets);
  const related = useSessionData(sessionId, selectionNonce, true, getSessionRelated);
  const outcome = useSessionData(sessionId, selectionNonce, viewMode === 'metrics', getSessionOutcome);
  const diffs = useSessionData(sessionId, selectionNonce, viewMode === 'diff', getSessionDiff);
  const commits = useSessionData(sessionId, selectionNonce, viewMode === 'diff', getSessionCommits);
  const sessionMeta = meta.data;

  // Inline conversation-rename (Claude Code's /rename equivalent).
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [savingTitle, setSavingTitle] = useState(false);
  const [titleError, setTitleError] = useState<string | null>(null);
  // Set after a successful rename so the header updates instantly without
  // waiting for a metadata refetch. "undefined" = no local edit this session.
  const [userTitleOverride, setUserTitleOverride] = useState<string | null | undefined>(undefined);

  // A new session starts with its own controls.
  useEffect(() => {
    setOpenPlan(null);
    setEditingTitle(false);
    setUserTitleOverride(undefined);
    setToolName(null);
    setFilter('all');
    setDeleteState('idle');
    setCopied(null);
  }, [sessionId]);

  // Auto-load the full conversation once per (session, mode) pair.
  // We track which (sessionId, viewMode) we've already triggered a load
  // for in a ref. Without this, sessions whose parent JSONL is an empty
  // stub (new-format Claude sessions where everything lives in
  // <id>/subagents/*) loop forever: messages.length stays 0 after every
  // load → effect re-fires → onLoadFull → no new messages → repeat.
  const autoLoadedFor = React.useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!sessionId) return;
    const derivedTool = sessionMeta?.tool || sessionInfo?.tool || 'claude';
    const shouldAutoLoad = derivedTool !== 'claude' || viewMode === 'full' || viewMode === 'metrics';
    if (!shouldAutoLoad) return;
    const key = `${sessionId}:${viewMode}`;
    if (autoLoadedFor.current.has(key)) return;
    if (messages.length > 0 || loading) return;
    autoLoadedFor.current.add(key);
    onLoadFull();
  }, [sessionId, sessionMeta?.tool, sessionInfo?.tool, messages.length, loading, onLoadFull, viewMode]);

  // When the user picks a different session the cache resets so the next
  // session can auto-load too.
  useEffect(() => {
    autoLoadedFor.current.clear();
  }, [sessionId, selectionNonce]);

  const filteredMessages = useMemo(() => messages.filter((m) =>
    showsIn(m, filter) && (!toolName || m.toolCalls?.some((tc) => tc.name === toolName))), [messages, filter, toolName]);

  // A paginated load holds a WINDOW of the session, not the session. Every
  // count on screen, and the last message rendered, describe that window —
  // so say so. Presenting "Showing 25 of 1148" for a 500-message window reads
  // as "this session has 25 user messages" when the real answer is unknown
  // until the rest is loaded.
  const sessionTotal = Math.max(totalMessages ?? 0, messages.length);
  const isWindowed = !!hasMoreMessages && messages.length < sessionTotal;

  if (!sessionId) {
    return (
      <div className="conversation-column cr-cv" data-empty="true">
        <p className="cr-pick">Choose a conversation to read it here.</p>
      </div>
    );
  }

  const tool = sessionMeta?.tool || sessionInfo?.tool || 'claude';
  const firstPrompt = stripInjectedBanners(searchResult?.firstPrompt || sessionInfo?.firstPrompt || sessionMeta?.contentPreview || '');
  // Some rows carry the first prompt in the summary field. That is no summary.
  const savedSummary = stripInjectedBanners(searchResult?.summary || sessionInfo?.summary || '');
  const summary = /^no summary( available)?$/i.test(savedSummary) || savedSummary === firstPrompt ? '' : savedSummary;

  // The summary of the canonical cleaner in utils/clean.ts, on one line.
  const extractTitle = (text: string | undefined): string => summaryTitle(text, 80);
  const projectPath = sessionInfo?.projectPath || searchResult?.projectPath || '';
  // A name that the user gave wins, then the name of the tool, then the summary.
  const userTitle = (userTitleOverride !== undefined ? userTitleOverride : undefined) ?? sessionMeta?.userTitle ?? sessionInfo?.userTitle ?? null;
  const toolTitle = sessionMeta?.toolTitle ?? sessionInfo?.toolTitle ?? null;
  const title =
    userTitle?.trim() ||
    toolTitle?.trim() ||
    extractTitle(summary) ||
    extractTitle(firstPrompt) ||
    sessionMeta?.slug ||
    projectPath.replace(/\\/g, '/').split('/').filter(Boolean).pop() ||
    'Conversation without a name';

  const saveTitle = async () => {
    if (savingTitle) return;
    setSavingTitle(true);
    setTitleError(null);
    try {
      const r = await renameConversation(sessionId, titleDraft.trim());
      setUserTitleOverride(r.userTitle);
      setEditingTitle(false);
    } catch (e) {
      setTitleError(e instanceof Error ? e.message : 'The name was not saved');
    } finally {
      setSavingTitle(false);
    }
  };

  const resumeCommand = resumeCommandFor(sessionId, tool);
  const handleResume = async () => {
    if (!resumeCommand) return;
    try {
      await navigator.clipboard.writeText(resumeCommand);
      setCopied('copied');
    } catch {
      // A page without HTTPS has no clipboard: show the command to copy by hand.
      setCopied('show');
      return;
    }
    setTimeout(() => setCopied(null), 4000);
  };

  const openLine = (line: number) => {
    setFilter('all');
    setToolName(null);
    setScrollToLine(line);
    setViewMode('full');
  };
  const openTools = (name?: string) => {
    setFilter('tools');
    setToolName(name ?? null);
    setViewMode('full');
  };
  const loadRest = onLoadAllMessages ?? onLoadMoreMessages;

  const secretCount = leakedSecrets(secrets.data).length;
  const plans = [...(related.data?.sessionPlans ?? []), ...(related.data?.projectPlans ?? [])];
  const siblings = related.data?.siblingSessionsInProject ?? [];
  const links = related.data?.links ?? [];
  const tabs = [
    { value: 'metrics', label: 'Overview' },
    { value: 'summary', label: 'Summary' },
    { value: 'full', label: 'Transcript' },
    { value: 'diff', label: 'Changes' },
    ...(plans.length > 0 ? [{ value: 'plans', label: `Plans ${plans.length}` }] : []),
    ...(secretCount > 0 ? [{ value: 'security', label: `Security ${secretCount}` }] : []),
    ...(siblings.length + links.length > 0 ? [{ value: 'related', label: 'Related' }] : []),
  ];
  const when = sessionInfo?.modified ? new Date(sessionInfo.modified) : null;

  return (
    <div className="conversation-column cr-cv" data-testid="conversation-viewer">
      <div className="cr-cv-in">
        <div className="cr-cv-bar">
          <Button variant="ghost" size="sm" icon="chevronLeft" onClick={onClose} data-testid="close-conversation">Back</Button>
          <span />
          {!editingTitle && (
            <Button variant="ghost" size="sm" onClick={() => { setTitleDraft(userTitle?.trim() || ''); setTitleError(null); setEditingTitle(true); }}>Rename</Button>
          )}
          {deleteState === 'idle' && (
            <Button variant="ghost" size="sm" onClick={() => setDeleteState('confirm')} data-testid="delete-conversation">Delete</Button>
          )}
          {resumeCommand && (
            <Button variant="primary" size="sm" icon={copied === 'copied' ? 'check' : undefined} onClick={() => void handleResume()} title={resumeCommand}>
              {copied === 'copied' ? 'Command copied' : 'Resume'}
            </Button>
          )}
        </div>

        {copied && resumeCommand && (
          <p className="cr-cv-command" role="status">
            {copied === 'copied' ? 'Paste this in your terminal:' : 'Run this in your terminal:'} <code>{resumeCommand}</code>
          </p>
        )}
        {deleteState !== 'idle' && (
          <div className="cr-cv-confirm" role="alertdialog" aria-label="Delete this conversation">
            <p>Delete this conversation from Chat Recall? You cannot undo this. The transcript on your computer stays.</p>
            {deleteError && <p role="alert">{deleteError}</p>}
            <div className="cr-cv-actions">
              <Button variant="danger" size="sm" disabled={deleteState === 'deleting'} onClick={handleDelete} data-testid="confirm-delete-conversation">
                {deleteState === 'deleting' ? 'Deleting…' : 'Delete'}
              </Button>
              <Button variant="ghost" size="sm" disabled={deleteState === 'deleting'} onClick={() => setDeleteState('idle')}>Cancel</Button>
            </div>
          </div>
        )}

        {editingTitle ? (
          <form className="cr-cv-rename" onSubmit={(e) => { e.preventDefault(); void saveTitle(); }}>
            <input
              className="cr-input-el"
              aria-label="Name of this conversation"
              autoFocus
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape') setEditingTitle(false); }}
              placeholder={title}
              maxLength={200}
            />
            <Button type="submit" variant="primary" disabled={savingTitle}>{savingTitle ? 'Saving…' : 'Save'}</Button>
            <Button type="button" variant="ghost" onClick={() => setEditingTitle(false)} disabled={savingTitle}>Cancel</Button>
            {titleError && <p role="alert">{titleError}</p>}
          </form>
        ) : (
          <h2 className="cr-cv-title">{title}</h2>
        )}

        <div className="cr-cv-where">
          <ToolBadge tool={tool} />
          {when && <span>{when.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</span>}
          {sessionMeta?.gitBranch && <span>Branch {sessionMeta.gitBranch}</span>}
          {projectPath && <span className="cr-cv-path">{projectPath}</span>}
        </div>

        <Tabs label="Parts of this conversation" value={viewMode} onChange={(v) => setViewMode(v as ViewMode)} options={tabs} />

        {viewMode === 'metrics' && (
          <ConversationOverview
            key={sessionId}
            meta={sessionMeta}
            metaLoading={meta.loading}
            outcome={outcome.data}
            outcomeLoading={outcome.loading}
            outcomeError={outcome.error}
            summary={summary}
            messages={messages}
            windowed={isWindowed}
            sessionTotal={sessionTotal}
            onLoadAll={loadRest}
            loadingMore={!!loadingMoreMessages}
            onOpenSummary={() => setViewMode('summary')}
            onOpenChanges={() => setViewMode('diff')}
            onOpenTools={openTools}
            onOpenLine={openLine}
          />
        )}

        {viewMode === 'summary' && <Summary key={sessionId} summary={summary} sessionId={sessionId} />}

        {viewMode === 'full' && (
          <div data-testid="conversation-full" className="cr-cv-stack">
            <div className="cr-cv-filters" role="group" aria-label="Messages to show">
              {FILTERS.map((f) => {
                const n = countIn(messages, f.id);
                return (f.id === 'all' || n > 0) && (
                  <button key={f.id} type="button" className="cr-pill" aria-pressed={filter === f.id && !toolName} onClick={() => { setFilter(f.id); setToolName(null); }}>
                    {f.label} <b>{n.toLocaleString()}</b>
                  </button>
                );
              })}
              {toolName && (
                <button type="button" className="cr-pill" aria-pressed="true" onClick={() => setToolName(null)}>
                  Only {toolLabel(toolName)} <b>{filteredMessages.length.toLocaleString()}</b><Icon name="x" size={14} />
                </button>
              )}
            </div>
            {isWindowed && <LoadNotice loaded={messages.length} total={sessionTotal} loading={!!loadingMoreMessages} onLoad={loadRest} />}

            <div className="cr-cv-messages">
              {loading && <p className="cr-cv-quiet">Loading…</p>}
              {!loading && filteredMessages.length === 0 && (
                <p className="cr-cv-quiet">
                  {messages.length === 0
                    ? 'This conversation has no messages of its own.'
                    : <>No message fits this filter. <button type="button" className="cr-link" onClick={() => { setFilter('all'); setToolName(null); }}>Show all</button></>}
                </p>
              )}
              {!loading && filteredMessages.map((msg, idx) => (
                <MessageBlock key={`${msg.line}-${idx}`} message={msg} highlight={scrollToLine != null && msg.line === scrollToLine} query={query} />
              ))}
            </div>
            {!loading && isWindowed && filteredMessages.length > 0 && (
              <LoadNotice loaded={messages.length} total={sessionTotal} loading={!!loadingMoreMessages} onLoad={loadRest} />
            )}

            {!loading && subagents.length > 0 && (
              <Plate title={`Subagent conversations (${subagents.length})`}>
                {subagents.map((sa) => (
                  <details key={sa.id} className="cr-cv-sub">
                    <summary>
                      <b>{sa.description || sa.agentType || 'Subagent'}</b>
                      <small>{[sa.description && sa.agentType, `${sa.messageCount} messages`, `${sa.toolUseCount} tool calls`].filter(Boolean).join(', ')}</small>
                    </summary>
                    {sa.messages.map((msg, idx) => (
                      <MessageBlock key={`${sa.id}-${msg.line}-${idx}`} message={msg} query={query} />
                    ))}
                  </details>
                ))}
              </Plate>
            )}
          </div>
        )}

        {viewMode === 'diff' && (
          <ConversationChanges
            key={sessionId}
            diff={diffs.data}
            diffLoading={diffs.loading}
            diffError={diffs.error}
            commits={commits.data}
            commitsError={commits.error}
            onOpenLine={openLine}
          />
        )}

        {viewMode === 'plans' && (openPlan ? (
          <div className="cr-cv-plan">
            <Button variant="ghost" size="sm" icon="chevronLeft" onClick={() => setOpenPlan(null)}>All plans</Button>
            <MemoryDetail
              item={{
                id: openPlan.id,
                source_type: openPlan.sourceType,
                title: openPlan.title,
                project_path: openPlan.projectPath,
                content_preview: openPlan.contentPreview,
                file_path: '',
                mtime: openPlan.mtime,
                indexed_at: openPlan.mtime,
                extra_json: '',
              } as MemoryMetadataRow}
              onSessionClick={onOpenSession}
              onOpenItem={onOpenItem}
            />
          </div>
        ) : related.loading ? <p className="cr-cv-quiet">Loading…</p> : (
          <div className="cr-cv-stack">
            <ItemList title="Written here" items={related.data?.sessionPlans ?? []} onOpen={setOpenPlan} />
            <ItemList title="Other plans of this project" items={related.data?.projectPlans ?? []} onOpen={setOpenPlan} />
            {plans.length === 0 && <p className="cr-cv-quiet">This project has no plans.</p>}
          </div>
        ))}

        {viewMode === 'related' && (related.loading ? <p className="cr-cv-quiet">Loading…</p> : (
          <div className="cr-cv-stack">
            <ItemList title="Linked to this conversation" items={links} onOpen={(i) => (i.sourceType === 'session' ? onOpenSession?.(i.id) : onOpenItem?.(i.sourceType, i.id))} />
            {siblings.length > 0 && (
              <Plate title="Other conversations of this project">
                <ul className="cr-rows">
                  {siblings.map((s) => (
                    <li key={s.sessionId}>
                      <button type="button" className="cr-cv-line" onClick={() => onOpenSession?.(s.sessionId)}>
                        <span>{extractTitle(s.summary) || extractTitle(s.firstPrompt) || s.sessionId.slice(0, 8)}</span>
                        <small>{new Date(s.modified).toLocaleDateString([], { dateStyle: 'medium' })}</small>
                      </button>
                    </li>
                  ))}
                </ul>
              </Plate>
            )}
            {siblings.length + links.length === 0 && <p className="cr-cv-quiet">Nothing else is linked to this conversation.</p>}
          </div>
        ))}

        {viewMode === 'security' && (
          <ConversationSecurity data={secrets.data} loading={secrets.loading} error={secrets.error} onOpenLine={openLine} onManage={onManageSecurity} />
        )}
      </div>
    </div>
  );
}

const FILTERS: Array<{ id: MessageFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'user', label: 'You' },
  { id: 'assistant', label: 'AI' },
  { id: 'thinking', label: 'Thinking' },
  { id: 'tools', label: 'Tool calls' },
  { id: 'edits', label: 'Edits' },
];

const EDIT_WORDS = ['write', 'replace', 'insert', 'edit', 'patch', 'create'];
function showsIn(m: Message, filter: MessageFilter): boolean {
  switch (filter) {
    case 'user': return m.role === 'user';
    case 'assistant': return m.role === 'assistant';
    case 'thinking': return !!m.thinking;
    case 'tools': return !!m.toolCalls?.length;
    case 'edits': return !!m.toolCalls?.some((tc) => EDIT_WORDS.some((w) => tc.name.toLowerCase().includes(w)));
    default: return true;
  }
}

/** Tool calls and edits count each call. The other filters count messages. */
function countIn(messages: Message[], filter: MessageFilter): number {
  if (filter === 'tools') return messages.reduce((n, m) => n + (m.toolCalls?.length ?? 0), 0);
  return messages.filter((m) => showsIn(m, filter)).length;
}

/** The page holds the first messages only. It says so where the list starts and where it stops. */
function LoadNotice({ loaded, total, loading, onLoad }: { loaded: number; total: number; loading: boolean; onLoad?: () => void }) {
  return (
    <div className="cr-cv-partial">
      <span>{loaded.toLocaleString()} of {total.toLocaleString()} messages are loaded.</span>
      {onLoad && <Button size="sm" disabled={loading} onClick={onLoad}>{loading ? 'Loading…' : 'Load the rest'}</Button>}
    </div>
  );
}

const KIND_WORD: Record<string, string> = { session: 'Conversation', plan: 'Plan', task: 'Task', claude_md: 'Instructions', history: 'Command', paste: 'Pasted text', diary: 'Note' };

function ItemList({ title, items, onOpen }: { title: string; items: RelatedItem[]; onOpen: (item: RelatedItem) => void }) {
  if (items.length === 0) return null;
  return (
    <Plate title={title}>
      <ul className="cr-rows">
        {items.map((item) => (
          <li key={`${item.sourceType}-${item.id}`}>
            <button type="button" className="cr-cv-line" onClick={() => onOpen(item)}>
              <span>{summaryTitle(item.title, 140) || item.title}</span>
              <small>{KIND_WORD[item.sourceType] ?? item.sourceType}{item.contentPreview ? `. ${summaryTitle(item.contentPreview, 160)}` : ''}</small>
            </button>
          </li>
        ))}
      </ul>
    </Plate>
  );
}

function Summary({ summary, sessionId }: { summary: string; sessionId: string }) {
  const [fresh, setFresh] = useState<string | null>(null);
  const [writing, setWriting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const text = fresh ?? summary;

  const write = async () => {
    setWriting(true);
    setError(null);
    try {
      setFresh((await regenerateSummary(sessionId)).summary);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setWriting(false);
    }
  };

  return (
    <Plate
      data-testid="conversation-summary"
      title="Summary"
      tools={text && <Button size="sm" onClick={() => void write()} disabled={writing}>{writing ? 'Writing…' : 'Write it again'}</Button>}
    >
      {error && <p className="cr-cv-failed" role="alert">The summary was not written: {error}</p>}
      {text ? (
        <div className="cr-prose"><ReactMarkdown remarkPlugins={[remarkGfm]}>{sectioned(text)}</ReactMarkdown></div>
      ) : (
        <>
          <p className="cr-cv-reason">This conversation has no summary yet.</p>
          <div className="cr-cv-actions"><Button variant="primary" onClick={() => void write()} disabled={writing}>{writing ? 'Writing…' : 'Write the summary'}</Button></div>
        </>
      )}
    </Plate>
  );
}

/** A summary names its parts as "**Request:** text". Each name becomes a heading. */
function sectioned(md: string): string {
  return md.replace(/^\s*\*\*([^*\n]{2,40}?):?\*\*:?[ \t]*/gm, (_m, name: string) => `\n### ${name}\n\n`);
}

/** What a tool call works on: a file, a command, a pattern or an address. */
function callTarget(input: any): string {
  const v = input?.file_path ?? input?.path ?? input?.command ?? input?.pattern ?? input?.query ?? input?.url ?? input?.description;
  return typeof v === 'string' ? v.split('\n')[0].slice(0, 200) : '';
}

function getLanguage(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() || '';
  const map: Record<string, string> = {
    js: 'javascript', ts: 'typescript', tsx: 'typescript', jsx: 'javascript',
    py: 'python', rb: 'ruby', go: 'go', rs: 'rust',
    sh: 'bash', bash: 'bash', zsh: 'bash',
    md: 'markdown', json: 'json', yml: 'yaml', yaml: 'yaml',
    dockerfile: 'dockerfile', docker: 'dockerfile',
    zig: 'zig', cpp: 'cpp', c: 'c', h: 'cpp',
    html: 'html', css: 'css', sql: 'sql',
  };
  const lowerPath = path.toLowerCase();
  if (lowerPath.includes('dockerfile')) return 'dockerfile';
  if (lowerPath.includes('.sh')) return 'bash';
  return map[ext] || 'text';
}

function MessageBlock({ message, highlight, query }: { message: Message; highlight?: boolean; query?: string }) {
  // Rehype plugin that <mark>s literal query-term occurrences in this message's
  // rendered markdown. Memoized on the query so it isn't rebuilt per render.
  const hlPlugin = useMemo(() => makeTermHighlighter(query), [query]);
  const renderContent = () => {
    if (!message.content) return null;
    return (
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={hlPlugin ? [hlPlugin] : []}
        components={{
          // Same look as the results-list <mark> (ConversationList) for consistency.
          mark: ({ children }) => (
            <mark style={{ background: 'var(--cr-warn-surf)', color: 'var(--cr-warn-500)', padding: '0 2px', borderRadius: 'var(--cr-radius-sm)' }}>
              {children}
            </mark>
          ),
          code({ className, children, ...props }) {
            const match = /language-(\w+)/.exec(className || '');
            if (match && String(children).includes('\n')) {
              return (
                <SyntaxHighlighter
                  language={match[1]}
                  style={vscDarkPlus}
                  customStyle={{ margin: '0.5rem 0', borderRadius: 'var(--cr-radius-sm)', maxWidth: '100%', overflowX: 'auto', WebkitOverflowScrolling: 'touch', overscrollBehaviorX: 'contain' }}
                >
                  {String(children).replace(/\n$/, '')}
                </SyntaxHighlighter>
              );
            }
            return (
              <code className={className} {...props}>
                {children}
              </code>
            );
          },
        }}
      >
        {message.content}
      </ReactMarkdown>
    );
  };

  return (
    <div
      className={`message message-${message.role}`}
      data-line={message.line}
      data-jumped={highlight ? '' : undefined}
    >
      <div className="cr-msg-in">
        <div className="cr-msg-who">
          <b>{message.role === 'user' ? 'You' : message.role === 'summary' ? 'Summary' : 'AI'}</b>
          {message.timestamp && <time dateTime={message.timestamp}>{new Date(message.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>}
        </div>

        {message.thinking && (
          <details className="cr-msg-think">
            <summary>Thinking</summary>
            <div>
              {message.thinking}
            </div>
          </details>
        )}

        <div className="cr-msg-text">{renderContent()}</div>
        
        {message.toolCalls && message.toolCalls.length > 0 && (
          <div className="cr-msg-tools">
            {message.toolCalls.map((tc, i) => {
              const hasOldNew = tc.input.old_string !== undefined && tc.input.new_string !== undefined;
              const isWrite = tc.name.toLowerCase().includes('write') && tc.input.content !== undefined;
              const isReplace = tc.name.toLowerCase().includes('replace');
              const isEdit = ['insert', 'edit', 'patch', 'create'].some(k => tc.name.toLowerCase().includes(k)) || isReplace || hasOldNew || isWrite;
              const isBash = ['bash', 'shell', 'command'].some(k => tc.name.toLowerCase().includes(k));
              const filePath = tc.input.file_path || tc.input.path || 'file';
              
              let diffText = '';
              if (hasOldNew) {
                try {
                  const patch = diff.createPatch(
                    filePath,
                    tc.input.old_string,
                    tc.input.new_string
                  );
                  diffText = patch.split('\n').slice(4).join('\n');
                } catch (e) {
                  console.error('Diff failed', e);
                }
              }

              return (
                <details key={i} className="cr-msg-tool" open={isEdit}>
                  <summary title={tc.name}>
                    <Icon name={isBash ? 'terminal' : isEdit ? 'edit' : 'zap'} size={16} />
                    <b>{toolLabel(tc.name)}</b>
                    <span>{callTarget(tc.input)}</span>
                    {tc.isError && <em>Failed</em>}
                  </summary>
                  <div>
                      
                      {isBash && tc.input.command ? (
                        <SyntaxHighlighter
                          language="bash"
                          style={vscDarkPlus}
                          customStyle={{ margin: 0, padding: '10px', borderRadius: 'var(--cr-radius-sm)', fontSize: '12px' }}
                        >
                          {tc.input.command}
                        </SyntaxHighlighter>
                      ) : diffText ? (
                        <DiffText text={diffText} />
                      ) : isWrite ? (
                         <div style={{ marginBottom: 8 }}>
                           <SyntaxHighlighter
                              language={getLanguage(filePath)}
                              style={vscDarkPlus}
                              customStyle={{ margin: 0, padding: '10px', borderRadius: 'var(--cr-radius-sm)', fontSize: '12px' }}
                            >
                              {tc.input.content}
                            </SyntaxHighlighter>
                         </div>
                      ) : isEdit && (tc.input.path || tc.input.file_path) ? (
                         <div style={{ marginBottom: 8 }}>
                           <pre style={{ margin: 0, padding: 10, background: 'var(--cr-ink-0)', borderRadius: 'var(--cr-radius-sm)', fontSize: 12, overflowX: 'auto', WebkitOverflowScrolling: 'touch', overscrollBehaviorX: 'contain' }}>
                             <code>{JSON.stringify(tc.input, null, 2)}</code>
                           </pre>
                         </div>
                      ) : (
                        <pre style={{ margin: 0, padding: 10, background: 'var(--cr-ink-0)', borderRadius: 'var(--cr-radius-sm)', fontSize: 12, overflowX: 'auto', WebkitOverflowScrolling: 'touch', overscrollBehaviorX: 'contain' }}>
                          <code>{JSON.stringify(tc.input, null, 2)}</code>
                        </pre>
                      )}

                      {tc.result && (
                        <>
                          <p>Answer</p>
                          <pre style={{ margin: 0, padding: 10, background: 'var(--cr-ink-0)', borderRadius: 'var(--cr-radius-sm)', fontSize: 12, overflowX: 'auto', WebkitOverflowScrolling: 'touch', overscrollBehaviorX: 'contain', opacity: 0.9 }}>
                            <code>{typeof tc.result === 'string' ? tc.result : JSON.stringify(tc.result, null, 2)}</code>
                          </pre>
                        </>
                      )}
                    </div>
                  </details>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
