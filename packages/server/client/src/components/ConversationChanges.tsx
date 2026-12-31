// What a conversation changed: its commits, then each file with its diff.
import React, { useState } from 'react';
import type { SessionCommitsResponse, SessionDiffFile, SessionDiffResponse } from '../services/api';
import { Lines } from './ConversationOverview';
import { Chip, Icon, Plate } from './primitives';

interface ChangesProps {
  diff: SessionDiffResponse | null;
  diffLoading: boolean;
  diffError: string | null;
  commits: SessionCommitsResponse | null;
  commitsError: string | null;
  onOpenLine: (line: number) => void;
}

export default function ConversationChanges({ diff, diffLoading, diffError, commits, commitsError, onOpenLine }: ChangesProps) {
  return (
    <div className="cr-cv-stack">
      <Files data={diff} loading={diffLoading} error={diffError} onOpenLine={onOpenLine} />
      <Commits data={commits} error={commitsError} />
    </div>
  );
}

function Files({ data, loading, error, onOpenLine }: { data: SessionDiffResponse | null; loading: boolean; error: string | null; onOpenLine: (line: number) => void }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  if (error) return <Plate title="Files"><p className="cr-cv-quiet">The files did not load: {error}</p></Plate>;
  if (!data || loading || data._computing || !Array.isArray(data.files)) return <Plate title="Files"><p className="cr-cv-quiet">Reading the edits…</p></Plate>;
  if (data.files.length === 0) return <Plate title="Files"><p className="cr-cv-quiet">This conversation changed no file.</p></Plate>;

  const churn = (f: SessionDiffFile) => f.linesAdded + f.linesRemoved;
  const files = [...data.files].sort((a, b) => churn(b) - churn(a));
  const max = Math.max(1, churn(files[0]));
  const root = data.projectPath ? `${data.projectPath.replace(/\/$/, '')}/` : '';
  const toggle = (file: string) => setOpen((prev) => {
    const next = new Set(prev);
    if (!next.delete(file)) next.add(file);
    return next;
  });

  return (
    <Plate
      title={`${files.length} ${files.length === 1 ? 'file' : 'files'} changed`}
      tools={<Lines added={data.totalLinesAdded} removed={data.totalLinesRemoved} />}
      data-testid="conversation-diff"
    >
      <ul className="cr-rows">
        {files.map((f, i) => {
          const path = root && f.file.startsWith(root) ? f.file.slice(root.length) : f.file;
          const cut = path.lastIndexOf('/') + 1;
          const on = open.has(f.file);
          return (
            <li key={f.file || i}>
              <button type="button" className="cr-row cr-cv-file" aria-expanded={on} title={f.file} onClick={() => toggle(f.file)}>
                <b><Icon name={on ? 'chevronDown' : 'chevronRight'} size={16} /> {path.slice(cut)}</b>
                <Lines added={f.linesAdded} removed={f.linesRemoved} />
                <small>{path.slice(0, cut)}</small>
                <small>{[f.reverted && 'changed back', f.failedEvents > 0 && `${f.failedEvents} failed`].filter(Boolean).join(', ')}</small>
                <u style={{ width: `${Math.max(1, (churn(f) / max) * 100)}%` }}>
                  <i style={{ flex: `${f.linesAdded} 0 0`, background: 'var(--cr-ok-500)' }} />
                  <i style={{ flex: `${f.linesRemoved} 0 0`, background: 'var(--cr-err-500)' }} />
                </u>
              </button>
              {on && <FileDetail file={f} onOpenLine={onOpenLine} />}
            </li>
          );
        })}
      </ul>
    </Plate>
  );
}

function FileDetail({ file, onOpenLine }: { file: SessionDiffFile; onOpenLine: (line: number) => void }) {
  return (
    <div className="cr-cv-filebody">
      {file.diff
        ? <DiffText text={file.diff} />
        : <p className="cr-cv-quiet">{file.reverted ? 'The file ended as it started.' : 'There is no text diff for this file.'}</p>}
      {file.events.length > 0 && (
        <ul className="cr-cv-edits">
          {file.events.map((e, i) => {
            const body = (
              <>
                <span>{new Date(e.tsIso || e.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                <b>{e.toolName}</b>
                {!e.succeeded && <em>{e.toolError || e.applyError ? `Failed: ${(e.toolError || e.applyError || '').slice(0, 120)}` : 'Failed'}</em>}
              </>
            );
            return (
              <li key={e.toolUseId || i}>
                {e.line > 0 ? <button type="button" title="Open this edit in the transcript" onClick={() => onOpenLine(e.line)}>{body}</button> : <div>{body}</div>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** A unified diff. The sign stays in each line, so the colour is not alone. */
export function DiffText({ text }: { text: string }) {
  const lines = text.replace(/\n$/, '').split('\n').filter((l) => !/^(---|\+\+\+|Index:|=====|\\ No newline)/.test(l));
  return (
    <pre className="cr-diff"><code>
      {lines.map((l, i) => (
        <span key={i} data-k={l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : l.startsWith('@@') ? 'at' : undefined}>{l || ' '}{'\n'}</span>
      ))}
    </code></pre>
  );
}

function Commits({ data, error }: { data: SessionCommitsResponse | null; error: string | null }) {
  if (error) return <Plate title="Commits"><p className="cr-cv-quiet">The commits did not load: {error}</p></Plate>;
  if (!data || data._computing || !Array.isArray(data.repos)) return <Plate title="Commits"><p className="cr-cv-quiet">Looking for commits…</p></Plate>;
  if (data.totalCommits === 0) return <Plate title="Commits"><p className="cr-cv-quiet">No commit was made during this conversation.</p></Plate>;
  return (
    <Plate title={`${data.totalCommits} ${data.totalCommits === 1 ? 'commit' : 'commits'}`} data-testid="conversation-commits">
      {data.repos.map((r) => (
        <React.Fragment key={r.repo}>
          {data.repos.length > 1 && <h3>{r.repoName}</h3>}
          <ul className="cr-rows">
            {r.commits.map((c) => (
              <li key={c.sha} className="cr-row">
                <b>{c.subject}</b>
                <Lines added={c.linesAdded} removed={c.linesRemoved} />
                <small><code>{c.shortSha}</code> by {c.authorName}, {new Date(c.authorIso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</small>
                <small>{c.matchedSessionFiles.length > 0 && <Chip kind="ok" size="sm">{c.matchedSessionFiles.length} of {c.files.length} files from here</Chip>}</small>
              </li>
            ))}
          </ul>
        </React.Fragment>
      ))}
    </Plate>
  );
}
