// The ended sessions: what each one was for, what it left open, and the way back into it.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getEndedSessions, type LiveSession } from '../services/api';
import { endedAt, groupEnded, toolOfLive, type Ending, type EndedRow } from '../utils/live-words';
import { Lines } from './ConversationOverview';
import { Button, Chip, Plate, ToolBadge } from './primitives';
import { plural, since } from './WorkParts';

interface ListProps {
  project: string; tool: string; quiet: boolean; openId: string;
  onQuiet: (on: boolean) => void; onSelect: (id: string) => void; onClearFilters: () => void;
}

export function EndedSessions({ project, tool, quiet, openId, onQuiet, onSelect, onClearFilters }: ListProps) {
  const [sessions, setSessions] = useState<LiveSession[] | null>(null);
  const [more, setMore] = useState(false);
  const [windowDays, setWindowDays] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const asked = useRef(0);

  const load = useCallback(async (offset: number) => {
    const turn = ++asked.current;
    setBusy(true);
    setError('');
    try {
      const page = await getEndedSessions({ project, tool, quiet, offset });
      if (turn !== asked.current) return;
      setSessions((old) => {
        const seen = new Set(offset ? old?.map((s) => s.sessionId) : []);
        return [...(offset ? old ?? [] : []), ...page.sessions.filter((s) => !seen.has(s.sessionId))];
      });
      setMore(page.hasMore);
      setWindowDays(page.windowDays);
    } catch (e) {
      if (turn === asked.current) setError(e instanceof Error && e.message ? e.message : 'The ended sessions did not load.');
    } finally {
      if (turn === asked.current) setBusy(false);
    }
  }, [project, tool, quiet]);
  useEffect(() => {
    setSessions(null);
    void load(0);
    return () => { asked.current += 1; };
  }, [load]);

  const groups = useMemo(() => groupEnded(sessions ?? []), [sessions]);
  const filtered = !!(project || tool);

  return (
    <div className="cr-ended" data-testid="sessions-plate">
      {error && <p role="alert" className="cr-work-error">{error} <button type="button" className="cr-link" onClick={() => void load(sessions?.length ?? 0)}>Try again</button></p>}
      {!sessions && !error && <Plate title="Ended sessions"><p role="status" className="cr-cv-quiet">Loading…</p></Plate>}
      {sessions?.length === 0 && (
        <Plate title="Ended sessions">
          <div className="cr-live-none" data-testid="sessions-empty">
            <p className="cr-cv-quiet">{filtered ? 'No ended session matches this project and tool.' : 'No session with a synced conversation has ended yet.'}</p>
            {filtered && <Button onClick={onClearFilters}>Show all projects and tools</Button>}
          </div>
        </Plate>
      )}
      {groups.map((g) => (
        <Plate key={g.label} title={g.label}>
          <ul className="cr-rows">
            {g.rows.map((r) => <li key={r.session.sessionId}><EndedLine row={r} current={r.session.sessionId === openId} onOpen={() => onSelect(r.session.sessionId === openId ? '' : r.session.sessionId)} /></li>)}
          </ul>
        </Plate>
      ))}
      {sessions && more && <Button onClick={() => void load(sessions.length)} disabled={busy}>{busy ? 'Loading…' : 'Show older sessions'}</Button>}
      {sessions && (
        <p className="cr-dec-note">
          {quiet ? 'The list includes sessions with one prompt and no changed file.' : 'Sessions with one prompt and no changed file are hidden.'}{' '}
          <button type="button" className="cr-link" onClick={() => onQuiet(!quiet)}>{quiet ? 'Hide them' : 'Show them'}</button>
          {windowDays !== null && ` Your plan shows the last ${plural(windowDays, 'day')}.`}
        </p>
      )}
    </div>
  );
}

function EndedLine({ row: { session: s, ending: e, runs }, current, onOpen }: { row: EndedRow; current: boolean; onOpen: () => void }) {
  return (
    <button type="button" className="cr-row cr-live-row" data-testid="live-session-row" aria-pressed={current} onClick={onOpen}>
      <b>{e.title}</b>
      <small>{since(endedAt(s))}</small>
      {e.left[0] && <span className="cr-live-doing cr-ended-left"><strong>Left open:</strong> {e.left[0]}</span>}
      <small className="cr-live-facts">
        {e.reason && <Chip size="sm" kind="warn">{e.reason}</Chip>}
        <ToolBadge tool={toolOfLive(s)} size="sm" />
        {s.project && <span>{s.project}</span>}
        <Result ending={e} />
        {runs > 1 && <span>{runs} times</span>}
      </small>
    </button>
  );
}

/** What a session changed: the files, the lines and the commits. */
export function Result({ ending: e }: { ending: Ending }) {
  if (!e.files && !e.commits) return <span>No files changed</span>;
  return (
    <>
      {e.files > 0 && <span>{plural(e.files, 'file')}</span>}
      {(e.added > 0 || e.removed > 0) && <Lines added={e.added} removed={e.removed} />}
      {e.result && <span>{e.result}</span>}
    </>
  );
}
