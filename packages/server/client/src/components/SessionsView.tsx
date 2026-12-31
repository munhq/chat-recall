import { useCallback, useEffect, useMemo, useState } from 'react';
import { SESSION_ID_PREFIXES, resumeCommandFor } from '@chat-recall/engine/core/resume-command.js';
import { Button, Chip, CopyButton, Icon, Note, Plate, Schedule, ToolBadge } from './primitives';
import { getLiveSession, getLiveSessions, getStoppedSessions, type LiveSession, type SessionMessage } from '../services/api';
import { TOOL_MAP, type ToolId } from '../services/tools';

/** How often the roster refreshes while the view is open. A session roster is
 *  a slow signal; a shorter interval would only add requests, not knowledge. */
const POLL_MS = 15_000;
const MESSAGE_LIMIT = 50;
const TOOL_IDS = Object.keys(TOOL_MAP) as ToolId[];

/** Compact relative time: "now", "3h", "2d", "5w". */
function relTime(ms?: number | null): string {
  if (!ms) return '—';
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 90) return 'now';
  const m = s / 60; if (m < 60) return `${Math.round(m)}m`;
  const h = m / 60; if (h < 24) return `${Math.round(h)}h`;
  const d = h / 24; if (d < 7) return `${Math.round(d)}d`;
  const w = d / 7; if (w < 52) return `${Math.round(w)}w`;
  return `${Math.round(d / 365)}y`;
}

/** The tool that drives a session. The process kind is a lifecycle word
 *  (tui, serve, run), not a product, so the label and the id decide first. */
function toolOf(s: LiveSession): ToolId | null {
  const hay = `${s.label ?? ''} ${s.sessionId} ${s.project ?? ''}`.toLowerCase();
  const named = TOOL_IDS.find((id) => hay.includes(id));
  if (named) return named;
  if (s.processKind && TOOL_IDS.includes(s.processKind as ToolId)) return s.processKind as ToolId;
  return null;
}

/** The tool of a stopped session. The hook that reported it puts the tool in the id. */
function toolOfStopped(s: LiveSession): ToolId | null {
  const named = Object.entries(SESSION_ID_PREFIXES).find(([, prefix]) => s.sessionId.startsWith(prefix))?.[0] ?? 'claude';
  return TOOL_IDS.includes(named as ToolId) ? (named as ToolId) : null;
}

/** The line that opens a session from any folder. Most tools find a session only from its own folder. */
function openLine(s: LiveSession): string | null {
  const resume = resumeCommandFor(s.sessionId);
  if (!resume || !s.cwd) return resume;
  return `cd '${s.cwd.replace(/'/g, `'\\''`)}' && ${resume}`;
}

function stateKind(state: LiveSession['state']): 'ok' | 'neutral' | 'warn' {
  return state === 'working' ? 'ok' : state === 'ended' ? 'warn' : 'neutral';
}

function kindTone(kind: string): 'neutral' | 'brand' | 'info' | 'warn' | 'err' {
  if (kind === 'ask') return 'brand';
  if (kind === 'report') return 'info';
  if (kind === 'blocked') return 'err';
  if (kind === 'handoff') return 'warn';
  return 'neutral';
}

function shortId(id: string | null): string {
  return id ? id.slice(0, 8) : 'a hook';
}

export function SessionsView() {
  const [sessions, setSessions] = useState<LiveSession[]>([]);
  const [stopped, setStopped] = useState<LiveSession[]>([]);
  const [includeEnded, setIncludeEnded] = useState(false);
  const [selected, setSelected] = useState<LiveSession | null>(null);
  const [messages, setMessages] = useState<SessionMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState('');
  const [detailError, setDetailError] = useState('');

  const load = useCallback(async (showSpinner = true) => {
    if (showSpinner) setLoading(true);
    try {
      const [next, lost] = await Promise.all([getLiveSessions({ includeEnded, limit: 200 }), getStoppedSessions()]);
      setSessions(next);
      setStopped(lost);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The live sessions are not available.');
    } finally {
      setLoading(false);
    }
  }, [includeEnded]);

  /* A failure here is a panel that did not load, not an empty thread: the
   * caption once read "0 messages, oldest first." under a bare
   * "getLiveSession failed:" notice. Keep the reason, clear the stale thread,
   * and leave the panel with a button that asks again. */
  const loadDetail = useCallback(async (sessionId: string) => {
    setDetailLoading(true);
    try {
      const detail = await getLiveSession(sessionId, MESSAGE_LIMIT);
      setMessages(detail.messages);
      setDetailError('');
    } catch (e) {
      setDetailError(e instanceof Error ? e.message : 'The messages are not available.');
      setMessages([]);
    } finally {
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    const timer = window.setInterval(() => { void load(false); }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  useEffect(() => {
    if (selected) void loadDetail(selected.sessionId);
    else setMessages([]);
  }, [selected, loadDetail]);

  // Working sessions first, then the ones with unread mail, then the most
  // recently seen. A roster ordered by anything else makes you read all of it.
  const ordered = useMemo(() => {
    const rank = (s: LiveSession) => (s.state === 'working' ? 0 : s.state === 'idle' ? 1 : 2);
    return [...sessions].sort((a, b) =>
      rank(a) - rank(b) ||
      (b.unread || 0) - (a.unread || 0) ||
      (b.lastSeen ?? b.updatedAt) - (a.lastSeen ?? a.updatedAt) ||
      a.sessionId.localeCompare(b.sessionId),
    );
  }, [sessions]);

  // The endpoint returns both directions, newest first. Reversing keeps the
  // server's deterministic order (created_at, then id) and reads like a chat.
  const thread = useMemo(() => [...messages].reverse(), [messages]);

  const byId = useMemo(() => {
    const map = new Map<string, LiveSession>();
    for (const s of sessions) map.set(s.sessionId, s);
    if (selected) map.set(selected.sessionId, selected);
    return map;
  }, [sessions, selected]);

  const labelOf = useCallback((id: string | null): string => {
    if (!id) return 'a hook';
    const s = byId.get(id);
    return s?.label || shortId(id);
  }, [byId]);

  const toolOfId = useCallback((id: string | null): ToolId | null => {
    if (!id) return null;
    const s = byId.get(id);
    return s ? toolOf(s) : null;
  }, [byId]);

  const selectedLabel = selected?.label ?? (selected ? shortId(selected.sessionId) : '');

  return (
    <div className="cr-sessions" data-testid="sessions-view" style={{ padding: 'clamp(10px, 2.5vw, 22px)', minWidth: 0 }}>
      <style>{`
        .cr-sessions { min-width: 0; }
        .cr-session-sub { margin-top: 2px; font-size: 12px; color: var(--cr-fg-3); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .cr-session-msg { padding: 12px 14px; min-width: 0; }
        .cr-session-msg + .cr-session-msg { border-top: 1px solid var(--cr-line-2); }
        .cr-session-msg-h { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; color: var(--cr-fg-3); }
        .cr-session-msg-h strong { color: var(--cr-fg-1); font-weight: 600; }
        .cr-session-msg-t { margin-left: auto; font-variant-numeric: tabular-nums; white-space: nowrap; }
        .cr-session-msg-b { margin-top: 6px; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14px; line-height: 1.55; color: var(--cr-fg-1); }
        .cr-session-copy { min-height: 28px; padding: 0 10px; border: 1px solid var(--cr-line-2); background: transparent; color: var(--cr-fg-1); font: inherit; font-size: 12px; white-space: nowrap; cursor: pointer; }
        .cr-session-copy:hover { border-color: var(--cr-fg-3); }
        .cr-session-copy:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
        .cr-session-empty { padding: 18px 14px; color: var(--cr-fg-3); font-size: 13px; }
        @media (max-width: 768px) {
          .cr-sessions { padding: 10px !important; }
          .cr-session-msg { padding: 10px 12px; }
        }
      `}</style>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 'clamp(10px, 2vw, 16px)', minWidth: 0 }}>
        {stopped.length > 0 && (
          <Plate
            data-testid="stopped-plate"
            title="Stopped by a reboot"
            tools={<Chip size="sm" kind="warn">{stopped.length}</Chip>}
            flush
          >
            <div style={{ padding: '12px 14px' }}>
              <Note cmd="chat-recall revive">
                Run this on the computer that restarted. It opens the Zellij and tmux sessions below in their earlier panes. For a session of a plain terminal, copy its command.
              </Note>
            </div>
            <Schedule
              scroll
              stack
              cols={[
                { key: 'session', head: 'Session', kind: 'pn' },
                { key: 'tool', head: 'Tool' },
                { key: 'pane', head: 'Ran in' },
                { key: 'stopped', head: 'Stopped', kind: 'rt' },
                { key: 'open', head: 'Open one', kind: 'rt' },
              ]}
              rows={stopped.map((s) => {
                const tool = toolOfStopped(s);
                const line = openLine(s);
                return {
                  id: s.sessionId,
                  cells: {
                    session: (
                      <div data-testid="stopped-session-row" style={{ minWidth: 0 }}>
                        <span style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{s.label ?? shortId(s.sessionId.replace(/^[a-z]+_/, ''))}</span>
                        <div className="cr-session-sub">{s.doing ?? s.cwd ?? s.sessionId}</div>
                      </div>
                    ),
                    tool: tool ? <ToolBadge tool={tool} size="sm" /> : <span style={{ color: 'var(--cr-fg-3)' }}>—</span>,
                    pane: s.pane ?? <span style={{ color: 'var(--cr-fg-3)' }}>—</span>,
                    stopped: <span title={s.stoppedAt ? new Date(s.stoppedAt).toLocaleString() : undefined}>{relTime(s.stoppedAt)}</span>,
                    open: line
                      ? <CopyButton className="cr-session-copy" text={line} title={line} label="Copy command" />
                      : <span style={{ color: 'var(--cr-fg-3)' }}>—</span>,
                  },
                };
              })}
            />
          </Plate>
        )}

        {/* Each plate is a figure of the marketing site on its own, so the
            capture script names each of them on its own. */}
        <Plate
          className="cr-figure-sessions"
          data-testid="sessions-plate"
          title="Live sessions"
          no="01"
          flush
          tools={
            <>
              <Button
                size="sm"
                variant={includeEnded ? 'primary' : 'secondary'}
                icon="check"
                onClick={() => setIncludeEnded((v) => !v)}
                data-testid="sessions-ended-toggle"
              >
                Show ended
              </Button>
              <Button size="sm" icon="refresh" disabled={loading} onClick={() => void load()} data-testid="sessions-refresh">
                Refresh
              </Button>
            </>
          }
        >
          <Schedule
            scroll
            stack
            caption="Sessions that are live now. Select one to read what it sent and received."
            cols={[
              { key: 'session', head: 'Session', kind: 'pn' },
              { key: 'tool', head: 'Tool' },
              { key: 'project', head: 'Project', optional: true },
              { key: 'doing', head: 'Doing', wide: true },
              { key: 'seen', head: 'Last seen', kind: 'rt', optional: true },
              { key: 'unread', head: 'Unread', kind: 'no', width: '72px' },
            ]}
            rows={ordered.map((s) => ({
              id: s.sessionId,
              current: selected?.sessionId === s.sessionId,
              onSelect: () => setSelected(s),
              cells: {
                session: (
                  <div data-testid="live-session-row" style={{ minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                      <span style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {s.label ?? shortId(s.sessionId)}
                      </span>
                      <Chip size="sm" kind={stateKind(s.state)}>{s.state}</Chip>
                    </div>
                    <div className="cr-session-sub">{s.cwd ?? s.sessionId}</div>
                  </div>
                ),
                tool: toolOf(s) ? <ToolBadge tool={toolOf(s) as ToolId} size="sm" /> : <span style={{ color: 'var(--cr-fg-3)' }}>—</span>,
                project: <span style={{ display: 'inline-block', maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', verticalAlign: 'bottom' }} title={s.cwd ?? undefined}>{s.project ?? '—'}</span>,
                doing: s.doing
                  ? <span style={{ overflowWrap: 'anywhere' }}>{s.doing}</span>
                  : <span style={{ color: 'var(--cr-fg-3)' }}>No line yet</span>,
                seen: <span title={new Date(s.lastSeen ?? s.updatedAt).toLocaleString()}>{relTime(s.lastSeen ?? s.updatedAt)}</span>,
                unread: s.unread > 0
                  ? <Chip size="sm" kind="brand">{s.unread}</Chip>
                  : <span style={{ color: 'var(--cr-fg-3)' }}>—</span>,
              },
            }))}
            empty={
              loading
                ? 'Loading sessions…'
                : includeEnded
                  ? 'No session has reported to this account yet.'
                  : 'No live sessions. Turn on “Show ended” to see finished ones.'
            }
          />
          {error && <div className="cr-session-empty" role="status">{error}</div>}
        </Plate>
        <Plate
          className="cr-figure-messages"
          data-testid="messages-plate"
          title={selected ? `Messages with ${selectedLabel}` : 'Messages'}
          no="02"
          flush
          caption={
            !selected
              ? 'Pick a session above to read what it sent and received.'
              : detailError
                ? 'The messages did not load.'
                : `${thread.length} message${thread.length === 1 ? '' : 's'}, oldest first.`
          }
        >
          {!selected ? (
            <div className="cr-session-empty" data-testid="sessions-empty">Select a session above to read its messages.</div>
          ) : detailLoading ? (
            <div className="cr-session-empty">Loading messages…</div>
          ) : detailError ? (
            <div className="cr-session-empty" role="status">
              {detailError}
              <div style={{ marginTop: 10 }}>
                <Button size="sm" onClick={() => void loadDetail(selected.sessionId)}>Try again</Button>
              </div>
            </div>
          ) : thread.length === 0 ? (
            <div className="cr-session-empty" data-testid="sessions-empty">No messages yet.</div>
          ) : (
            thread.map((m) => {
              const senderTool = toolOfId(m.fromSession);
              return (
                <div className="cr-session-msg" data-testid="session-message" key={m.id}>
                  <div className="cr-session-msg-h">
                    <strong>{labelOf(m.fromSession)}</strong>
                    <Icon name="arrowRight" size={13} />
                    <span>{labelOf(m.toSession)}</span>
                    {senderTool && <ToolBadge tool={senderTool} size="sm" />}
                    {m.kind && m.kind !== 'fyi' && <Chip size="sm" kind={kindTone(m.kind)}>{m.kind}</Chip>}
                    {m.replyTo && <Chip size="sm" kind="neutral">reply</Chip>}
                    <span className="cr-session-msg-t" title={new Date(m.createdAt).toLocaleString()}>{relTime(m.createdAt)}</span>
                  </div>
                  <div className="cr-session-msg-b" data-testid="session-message-body">{m.body}</div>
                </div>
              );
            })
          )}
        </Plate>
      </div>
    </div>
  );
}
