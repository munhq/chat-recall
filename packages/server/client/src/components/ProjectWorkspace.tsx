// One project: its overview, its code, its conversations, what changed in it and
// what was decided for it. A conversation opens inside the project.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useCodeProject, type CodeIntel } from '../hooks/useCodeProject';
import { useConversation } from '../hooks/useConversation';
import { getRecentSessionsPage, patchCodeProjectLabel, type SessionInfo } from '../services/api';
import { useUrlState } from '../services/url-state';
import type { Place } from '../utils/decision-words';
import { PROJECT_KINDS, projectAddress, projectKind } from '../utils/code-words';
import ActivityTimeline from './ActivityTimeline';
import ConversationViewer from './ConversationViewer';
import { DecisionList } from './Decisions';
import KnowledgeGraph from './KnowledgeGraph';
import ProjectCode from './ProjectCode';
import ProjectOverview from './ProjectOverview';
import { Button, Note, Plate, SegmentedControl, Tabs } from './primitives';
import { SessionRows, sessionRow } from './WorkParts';

type View = 'overview' | 'code' | 'conversations' | 'activity' | 'knowledge';
const VIEWS: Array<{ value: View; label: string }> = [
  { value: 'overview', label: 'Overview' },
  { value: 'code', label: 'Code' },
  { value: 'conversations', label: 'Conversations' },
  { value: 'activity', label: 'Activity' },
  { value: 'knowledge', label: 'Decisions' },
];
const PAGE = 30;

interface WorkspaceProps {
  projectId: string;
  projectName: string;
  /** The folder of the project, when the server knows it. */
  projectPath?: string;
  toolFilter: string;
  onBack: () => void;
}

export default function ProjectWorkspace({ projectId, projectName, projectPath, toolFilter, onBack }: WorkspaceProps) {
  const [view, setView] = useUrlState('lens', 'overview', { valid: (v) => VIEWS.some((o) => o.value === v), clearOnUnmount: true });
  const [openId, setOpenId] = useUrlState('conversation', '', { push: true, clearOnUnmount: true });
  const [tab, setTab] = useState<string | undefined>();
  const first = useRef(true);
  useEffect(() => {
    // The address chose the view of the first project.
    if (first.current) { first.current = false; return; }
    setView('overview');
    setOpenId('');
  }, [projectId]); // eslint-disable-line react-hooks/exhaustive-deps

  const { code, loading, failed, reload } = useCodeProject(projectId, projectPath);
  const id = code?.project.projectId ?? projectId;
  const sessions = useSessions(id, toolFilter, !loading);
  const conv = useConversation();
  const { open, close } = conv;

  const read = useCallback((sid: string, at?: string) => { setTab(at); setOpenId(sid); }, [setOpenId]);
  useEffect(() => {
    if (openId) open(openId, sessions.rows.find((s) => s.sessionId === openId) ?? null);
    else close();
  }, [openId]); // eslint-disable-line react-hooks/exhaustive-deps -- a refresh of the list must not open the conversation again

  if (openId) {
    return (
      <ConversationViewer
        key={openId}
        initialTab={tab}
        selectionNonce={conv.selectionNonce} sessionId={openId} sessionInfo={conv.sessionInfo}
        messages={conv.messages} subagents={conv.subagents} totalMessages={conv.total} hasMoreMessages={conv.hasMore}
        loading={conv.loading} loadingMoreMessages={conv.loadingMore}
        onLoadMoreMessages={conv.loadMore} onLoadAllMessages={conv.loadAll} onLoadFull={conv.loadFull}
        onClose={() => setOpenId('')} searchResult={null}
      />
    );
  }

  return (
    <div className="cr-page" data-testid="project-workspace">
      <div className="cr-page-in">
        <header className="cr-proj-head">
          <Button variant="ghost" icon="chevronLeft" onClick={onBack}>Projects</Button>
          <div>
            <h1>{projectName}</h1>
            <p>{projectAddress(id)}</p>
          </div>
          {code && <Kind code={code} onChanged={reload} />}
        </header>
        <Tabs label={projectName} value={view} onChange={setView} options={VIEWS} />
        {failed && <Plate title="The code scan did not load"><Button onClick={reload}>Try again</Button></Plate>}
        {view === 'overview' && !failed && (
          <ProjectOverview projectId={id} code={code} loading={loading} onReload={reload} sessions={sessions.loading ? null : sessions} onOpenSession={read} onView={setView} />
        )}
        {view === 'code' && !failed && (code ? <ProjectCode code={code} onOpenSession={read} /> : loading ? <p role="status" className="cr-cv-quiet">Loading the code scan…</p> : (
          <Note title="The code of this project is not scanned" cmd="npx chat-recall code index"><div className="cr-note-p">Run this command in the folder of the project.</div></Note>
        ))}
        {view === 'conversations' && <Conversations sessions={sessions} onOpen={read} />}
        {view === 'activity' && <ActivityTimeline projectFilter={id} toolFilter={toolFilter} onSessionClick={(sid) => read(sid, 'diff')} />}
        {view === 'knowledge' && <Knowledge projectId={id} name={projectName.split('/').pop() || projectName} onOpen={read} />}
      </div>
    </div>
  );
}

/** What the project is. The advice for the AI follows the choice. */
function Kind({ code, onChanged }: { code: CodeIntel; onChanged: () => void }) {
  const kind = projectKind(code.project.label);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const change = async (value: string) => {
    setBusy(true);
    setFailed(false);
    const ok = await patchCodeProjectLabel(code.project.projectId, value || null).catch(() => false);
    setBusy(false);
    if (ok) onChanged(); else setFailed(true);
  };
  return (
    <label className="cr-proj-kind">
      <span>Kind of project</span>
      <select className="cr-select" value={kind?.value ?? ''} disabled={busy} onChange={(e) => change(e.target.value)}>
        <option value="">Not set</option>
        {PROJECT_KINDS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
      </select>
      <small role={failed ? 'alert' : undefined}>{failed ? 'The kind was not saved.' : kind?.effect ?? 'It sets the safety advice for your AI.'}</small>
    </label>
  );
}

interface Sessions { rows: SessionInfo[]; total: number; hasMore: boolean; loading: boolean; more: () => void; moreBusy: boolean }

function useSessions(projectId: string, toolFilter: string, ready: boolean): Sessions {
  const [state, setState] = useState<{ rows: SessionInfo[]; total: number; hasMore: boolean; loading: boolean }>({ rows: [], total: 0, hasMore: false, loading: true });
  const [moreBusy, setMoreBusy] = useState(false);
  const scope = `${projectId}|${toolFilter}`;
  const current = useRef(scope);
  current.current = scope;
  const page = useCallback((offset: number) => getRecentSessionsPage({
    limit: PAGE, offset, projectFilter: projectId, toolFilter: toolFilter === 'all' ? undefined : toolFilter,
  }), [projectId, toolFilter]);

  useEffect(() => {
    if (!ready) return;
    setState((s) => ({ ...s, loading: true }));
    page(0)
      .then((p) => { if (current.current === scope) setState({ rows: p.sessions, total: p.total, hasMore: p.hasMore, loading: false }); })
      .catch(() => { if (current.current === scope) setState({ rows: [], total: 0, hasMore: false, loading: false }); });
  }, [page, scope, ready]);

  const more = () => {
    setMoreBusy(true);
    page(state.rows.length)
      .then((p) => {
        if (current.current !== scope) return;
        setState((s) => {
          const seen = new Set(s.rows.map((r) => r.sessionId));
          return { ...s, rows: [...s.rows, ...p.sessions.filter((r) => !seen.has(r.sessionId))], hasMore: p.hasMore };
        });
      })
      .catch(() => { /* the button stays, so the reader can press it again */ })
      .finally(() => setMoreBusy(false));
  };
  return { ...state, more, moreBusy };
}

function Conversations({ sessions, onOpen }: { sessions: Sessions; onOpen: (id: string) => void }) {
  if (sessions.loading && sessions.rows.length === 0) return <p role="status" className="cr-cv-quiet">Loading conversations…</p>;
  if (sessions.rows.length === 0) return <Plate title="No conversations"><p className="cr-cv-quiet">A conversation appears here after it syncs.</p></Plate>;
  return (
    <Plate title={`${sessions.total.toLocaleString()} ${sessions.total === 1 ? 'conversation' : 'conversations'}`}>
      <SessionRows rows={sessions.rows.map(sessionRow)} onOpen={onOpen} />
      {sessions.hasMore && <button type="button" className="cr-more" disabled={sessions.moreBusy} onClick={sessions.more}>{sessions.moreBusy ? 'Loading…' : 'Show more'}</button>}
    </Plate>
  );
}

function Knowledge({ projectId, name, onOpen }: { projectId: string; name: string; onOpen: (id: string) => void }) {
  const [part, setPart] = useUrlState('show', 'decisions', { valid: (v) => v === 'decisions' || v === 'facts', clearOnUnmount: true });
  const place = useMemo<Place>(() => ({ id: projectId, label: name, kind: 'project' }), [projectId, name]);
  return (
    <>
      <SegmentedControl label="Decisions and facts" value={part} onChange={setPart} options={[{ value: 'decisions', label: 'Decisions' }, { value: 'facts', label: 'Facts' }]} />
      {part === 'decisions' ? <DecisionList place={place} onOpenSession={onOpen} /> : <KnowledgeGraph entity={name} onOpenSession={onOpen} />}
    </>
  );
}
