// Parts that each view of a project uses: a button that copies a prompt, a
// button that puts work on the board, and the rows of conversations.
import React, { useEffect, useRef, useState } from 'react';
import { createTask, getFileSessions, type SessionInfo } from '../services/api';
import { ago } from '../services/sync-label';
import { summaryTitle } from '../utils/clean';
import { copyText } from '../utils/copy';
import { Lines, STATUS_WORD } from './ConversationOverview';
import { Button, ToolBadge } from './primitives';

export const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString()} ${n === 1 ? one : many}`;
export const since = (at: number | string | null | undefined): string => {
  const ms = typeof at === 'string' ? Date.parse(at) : at;
  return ms ? ago(Date.now() - ms) : '';
};

export function CopyPrompt({ text, label = 'Copy prompt', variant = 'primary', title }: { text: string; label?: string; variant?: 'primary' | 'secondary'; title?: string }) {
  const [state, setState] = useState<'copied' | 'failed' | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = async () => {
    setState(await copyText(text) ? 'copied' : 'failed');
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState(null), 1600);
  };
  return <Button variant={variant} title={title} onClick={copy}>{state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : label}</Button>;
}

export function AddTask({ title, description, projectId, label = 'Add to tasks', onAdded }: { title: string; description: string; projectId: string; label?: string; onAdded?: () => void }) {
  const [state, setState] = useState<'busy' | 'added' | null>(null);
  const [error, setError] = useState('');
  const add = async () => {
    setState('busy');
    setError('');
    try {
      await createTask({ title, description, projectId });
      setState('added');
      onAdded?.();
    } catch (e) {
      setState(null);
      setError(e instanceof Error ? e.message : 'The task was not saved.');
    }
  };
  return (
    <>
      <Button onClick={add} disabled={state !== null}>{state === 'added' ? 'On the task board' : state === 'busy' ? 'Adding…' : label}</Button>
      {error && <span role="alert" className="cr-work-error">{error}</span>}
    </>
  );
}

/** The text that the reader copies, shown before they copy it. */
export function PromptText({ text, label = 'Show the prompt' }: { text: string; label?: string }) {
  return (
    <details className="cr-work-prompt">
      <summary>{label}</summary>
      <pre>{text}</pre>
    </details>
  );
}

export interface SessionRow {
  id: string;
  title: string;
  tool?: string;
  status?: string;
  at?: number | string;
  files?: number;
  added?: number;
  removed?: number;
}

export const sessionRow = (s: SessionInfo): SessionRow => ({
  id: s.sessionId,
  title: (s.userTitle || s.toolTitle || summaryTitle(s.summary, 140) || s.firstPrompt || 'Untitled conversation').replace(/\s+/g, ' ').trim().slice(0, 140),
  tool: s.tool || 'claude', status: s.outcome?.status, at: s.modified,
  files: s.outcome?.files, added: s.outcome?.linesAdded, removed: s.outcome?.linesRemoved,
});

const STATUS = STATUS_WORD as Record<string, { label: string; tone: string } | undefined>;

export function SessionRows({ rows, onOpen, 'data-testid': testId }: { rows: SessionRow[]; onOpen: (id: string) => void; 'data-testid'?: string }) {
  return (
    <ul className="cr-rows" data-testid={testId}>
      {rows.map((s) => {
        const status = s.status && s.status !== 'unknown' ? STATUS[s.status] : undefined;
        return (
          <li key={s.id}>
            <button type="button" className="cr-row cr-work-session" onClick={() => onOpen(s.id)}>
              <b>{s.title}</b>
              {(s.added || s.removed) ? <Lines added={s.added ?? 0} removed={s.removed ?? 0} /> : <span />}
              <small>
                {s.tool && <ToolBadge tool={s.tool} size="sm" />}
                {status && <span data-tone={status.tone}>{status.label}</span>}
                {!!s.files && <span>{plural(s.files, 'file')}</span>}
              </small>
              <small>{since(s.at)}</small>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** The conversations that edited one file. */
export function FileHistory({ projectId, file, onOpen }: { projectId: string; file: string; onOpen: (id: string) => void }) {
  const [state, setState] = useState<{ total: number; sessions: SessionInfo[] } | 'failed' | null>(null);
  useEffect(() => {
    let on = true;
    setState(null);
    getFileSessions(projectId, file, 5).then((d) => { if (on) setState(d); }).catch(() => { if (on) setState('failed'); });
    return () => { on = false; };
  }, [projectId, file]);
  if (state === null) return <p className="cr-cv-quiet">Looking for conversations…</p>;
  if (state === 'failed') return <p className="cr-cv-quiet">The conversations did not load.</p>;
  if (state.sessions.length === 0) return <p className="cr-cv-quiet">No synced conversation edited this file.</p>;
  return (
    <>
      <h3>{state.total === 1 ? 'One conversation edited this file' : `${state.total} conversations edited this file`}</h3>
      <SessionRows rows={state.sessions.map(sessionRow)} onOpen={onOpen} data-testid="file-session-history" />
    </>
  );
}
