// The problems that the code scan found, one row for each rule that a project
// breaks. A row opens to the reason, the places and the ways to act on it.
import React, { useMemo, useState } from 'react';
import type { CodeFinding } from '../services/api';
import { groupFindings, groupPrompt, placeOf, severityOf, shortProject, topicOf, SEVERITIES, type FindingGroup } from '../utils/code-words';
import { Chip, Icon, Input, Plate } from './primitives';
import { AddTask, CopyPrompt, FileHistory, PromptText, plural } from './WorkParts';
import { countOf } from '../utils/group';

const FIRST = 20;
const FIRST_PLACES = 8;

interface FindingListProps {
  findings: CodeFinding[];
  onOpenSession: (id: string) => void;
  /** Without these, the rows are all of one project. */
  projectName?: (id: string) => string;
  onOpenProject?: (id: string) => void;
  initialSeverity?: string | null;
}

export default function FindingList({ findings, onOpenSession, projectName, onOpenProject, initialSeverity = null }: FindingListProps) {
  const [severity, setSeverity] = useState<string | null>(initialSeverity);
  const [topic, setTopic] = useState('');
  const [project, setProject] = useState('');
  const [text, setText] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const nameOf = projectName ?? shortProject;

  const topics = useMemo(() => [...new Set(findings.map((f) => topicOf(f.category)))].sort(), [findings]);
  const projects = useMemo(() => [...new Set(findings.map((f) => f.projectId))].sort((a, b) => nameOf(a).localeCompare(nameOf(b))), [findings, nameOf]);

  // The counts of the severities follow the other filters.
  const inScope = useMemo(() => {
    const q = text.trim().toLowerCase();
    return findings.filter((f) => (!topic || topicOf(f.category) === topic) && (!project || f.projectId === project)
      && (!q || `${f.title} ${f.file} ${f.rule} ${nameOf(f.projectId)}`.toLowerCase().includes(q)));
  }, [findings, topic, project, text, nameOf]);
  const bySeverity = useMemo(() => countOf(inScope, (f) => severityOf(f.severity).id), [inScope]);
  const groups = useMemo(() => groupFindings(severity ? inScope.filter((f) => severityOf(f.severity).id === severity) : inScope), [inScope, severity]);
  const shown = all ? groups : groups.slice(0, FIRST);

  return (
    <Plate data-testid="finding-list">
      <div className="cr-find-filters">
        <div className="cr-cv-moods" role="group" aria-label="Severity">
          {SEVERITIES.map((s) => {
            const n = bySeverity.get(s.id) ?? 0;
            return (
              <button key={s.id} type="button" className="cr-pill" aria-pressed={severity === s.id} disabled={n === 0 && severity !== s.id} onClick={() => setSeverity(severity === s.id ? null : s.id)}>
                <i style={{ background: s.color }} />{s.label} <b>{n.toLocaleString()}</b>
              </button>
            );
          })}
        </div>
        <div className="cr-find-more">
          <Input type="search" icon="search" placeholder="Find a problem or a file" aria-label="Find a problem or a file" value={text} onChange={(e) => setText(e.target.value)} onClear={() => setText('')} />
          {topics.length > 1 && (
            <select className="cr-select" aria-label="Topic" value={topic} onChange={(e) => setTopic(e.target.value)}>
              <option value="">All topics</option>
              {topics.map((t) => <option key={t}>{t}</option>)}
            </select>
          )}
          {onOpenProject && projects.length > 1 && (
            <select className="cr-select" aria-label="Project" value={project} onChange={(e) => setProject(e.target.value)}>
              <option value="">All projects</option>
              {projects.map((p) => <option key={p} value={p}>{nameOf(p)}</option>)}
            </select>
          )}
        </div>
      </div>

      {groups.length === 0 ? <p className="cr-cv-quiet">{findings.length === 0 ? 'The scan found no problem.' : 'No problem matches these filters.'}</p> : (
        <ul className="cr-rows">
          {shown.map((g) => (
            <li key={g.key}>
              <Head group={g} open={open === g.key} where={onOpenProject ? nameOf(g.projectId) : undefined} onToggle={() => setOpen(open === g.key ? null : g.key)} />
              {open === g.key && <Detail group={g} onOpenSession={onOpenSession} onOpenProject={onOpenProject} name={nameOf(g.projectId)} />}
            </li>
          ))}
        </ul>
      )}
      {groups.length > FIRST && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${groups.length}`}</button>}
    </Plate>
  );
}

function Head({ group: g, open, where, onToggle }: { group: FindingGroup; open: boolean; where?: string; onToggle: () => void }) {
  const s = severityOf(g.severity);
  return (
    <button type="button" className="cr-row cr-find-row" aria-expanded={open} onClick={onToggle}>
      <b><Icon name={open ? 'chevronDown' : 'chevronRight'} size={16} /> {g.title}</b>
      <Chip kind={s.kind} size="sm">{s.label}</Chip>
      <small>{[where, topicOf(g.category), g.items.length === 1 ? placeOf(g.items[0]) : ''].filter(Boolean).join(', ')}</small>
      <small>{g.items.length > 1 ? plural(g.items.length, 'place') : ''}</small>
    </button>
  );
}

function Detail({ group: g, name, onOpenSession, onOpenProject }: { group: FindingGroup; name: string; onOpenSession: (id: string) => void; onOpenProject?: (id: string) => void }) {
  const [all, setAll] = useState(false);
  const [file, setFile] = useState<string | null>(g.items.length === 1 ? g.items[0].file : null);
  const prompt = groupPrompt(g);
  const places = all ? g.items : g.items.slice(0, FIRST_PLACES);
  return (
    <div className="cr-work-body">
      <p>{g.why}</p>
      <div className="cr-cv-actions">
        <CopyPrompt text={prompt} />
        <AddTask title={g.items.length > 1 ? `${g.title} (${g.items.length} places)` : g.title} description={`${g.why}\n\n${prompt}`} projectId={g.projectId} />
        {onOpenProject && <button type="button" className="cr-link" onClick={() => onOpenProject(g.projectId)}>Open {name}</button>}
      </div>
      <PromptText text={prompt} />
      {g.items.length > 1 ? (
        <>
          <h3>Places</h3>
          <ul className="cr-find-places">
            {places.map((f) => (
              <li key={f.id}>
                <button type="button" aria-expanded={file === f.id} title="Show who edited this file" onClick={() => setFile(file === f.id ? null : f.id)}>{placeOf(f)}</button>
                {f.snippet && <code>{f.snippet}</code>}
                {file === f.id && <FileHistory projectId={f.projectId} file={f.file} onOpen={onOpenSession} />}
              </li>
            ))}
          </ul>
          {g.items.length > FIRST_PLACES && <button type="button" className="cr-link" onClick={() => setAll(!all)}>{all ? 'Show fewer places' : `Show all ${g.items.length} places`}</button>}
        </>
      ) : (
        <>
          {g.items[0].snippet && <pre className="cr-find-code">{g.items[0].snippet}</pre>}
          {file && <FileHistory projectId={g.projectId} file={file} onOpen={onOpenSession} />}
        </>
      )}
    </div>
  );
}
