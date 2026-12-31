// What is decided, where it applies, what is still open, and what the
// conversations say that nobody confirmed. The server works out which decision
// wins for a place. This page shows its answer.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { getDecisions, invalidateKgFact, recordDecision, resolveCandidate, type Decision, type DecisionsResponse } from '../services/api';
import { useUrlState } from '../services/url-state';
import { areaLabel, areaQuestion, decideTask, EVERYWHERE, placeArgs, placesOf, sourceOf, type Place } from '../utils/decision-words';
import { groupOf } from '../utils/group';
import KnowledgeGraph from './KnowledgeGraph';
import { Button, Chip, Icon, Input, Page, Plate, Tabs } from './primitives';
import { AddTask, plural } from './WorkParts';

const day = (v: string | null): string => {
  const ms = v ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }) : '';
};

interface PageProps { tree: Parameters<typeof placesOf>[0]; onOpenSession: (id: string) => void }

export default function Decisions({ tree, onOpenSession }: PageProps) {
  const [tab, setTab] = useUrlState('show', 'decisions', { valid: (v) => v === 'decisions' || v === 'facts', clearOnUnmount: true });
  const [at, setAt] = useUrlState('for', '', { clearOnUnmount: true });
  const places = useMemo(() => placesOf(tree), [tree]);
  // The address can name a project that the list does not hold yet.
  const place = places.find((p) => p.id === at) ?? { id: at, label: at.split(/[/:]/).pop() || at, kind: at.startsWith('ws:') ? 'folder' : 'project' } as Place;
  const folders = places.filter((p) => p.kind === 'folder');
  const projects = places.filter((p) => p.kind === 'project');
  const known = places.includes(place);
  return (
    <Page
      title="Decisions" data-testid="decisions-page"
      lead="Your AI tools read these before they write code."
      tools={tab === 'decisions' ? (
        <label className="cr-dec-for">
          <span>For</span>
          <select className="cr-select" value={place.id} onChange={(e) => setAt(e.target.value)}>
            <option value="">{EVERYWHERE.label}</option>
            {folders.length > 0 && <optgroup label="Folders">{folders.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</optgroup>}
            {projects.length > 0 && <optgroup label="Projects">{projects.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</optgroup>}
            {at && !known && <option value={at}>{place.label}</option>}
          </select>
        </label>
      ) : undefined}
    >
      <Tabs label="Decisions and facts" value={tab} onChange={setTab} options={[{ value: 'decisions', label: 'Decisions' }, { value: 'facts', label: 'Facts' }]} />
      {tab === 'decisions' ? <DecisionList key={place.id} place={at ? place : EVERYWHERE} onOpenSession={onOpenSession} /> : <KnowledgeGraph onOpenSession={onOpenSession} />}
    </Page>
  );
}

/** The decisions of one place. A project page shows the same list. */
export function DecisionList({ place, onOpenSession }: { place: Place; onOpenSession: (id: string) => void }) {
  const [data, setData] = useState<DecisionsResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState('');
  const [form, setForm] = useState<string | null>(null);
  const load = useCallback(async () => {
    const { project, workspace } = placeArgs(place);
    try { setData(await getDecisions({ project, workspace, includeCandidates: true })); setFailed(false); }
    catch { setFailed(true); }
  }, [place]);
  useEffect(() => { void load(); }, [load]);

  if (failed) return <Plate title="The decisions did not load"><Button onClick={load}>Try again</Button></Plate>;
  if (!data) return <p role="status" className="cr-cv-quiet">Loading the decisions…</p>;
  const { decisions, gaps, candidates, areas } = data;
  const saved = () => { setForm(null); void load(); };
  const openAreas = gaps.map((g) => g.area);
  return (
    <div className="cr-cols cr-dec">
      <div>
        <Plate
          title="Decided"
          tools={<button type="button" className="cr-link" aria-expanded={form === ''} onClick={() => setForm(form === '' ? null : '')}><Icon name="plus" size={15} />Add</button>}
        >
          {form === '' && <DecideForm place={place} areas={areas} onSaved={saved} onCancel={() => setForm(null)} />}
          {decisions.length === 0 ? (
            <p className="cr-cv-quiet">Nothing is decided{place.kind === 'all' ? '' : ` for ${place.label}`} yet. Decide one of the open areas, or tell your AI to record the next choice that you make together.</p>
          ) : (
            <ul className="cr-rows">
              {decisions.map((d) => {
                const on = open === d.area;
                const from = sourceOf(d, place);
                return (
                  <li key={d.area}>
                    <button type="button" className="cr-dec-row" aria-expanded={on} onClick={() => setOpen(on ? '' : d.area)}>
                      <span>{areaLabel(d.area)}</span>
                      <b>{d.value}</b>
                      <small>{day(d.since)}</small>
                      {(from || d.override) && (
                        <small className="cr-dec-from">{from}{d.override && <Chip kind="warn" size="sm">Different from the wider rule</Chip>}</small>
                      )}
                    </button>
                    {on && <DecisionDetail d={d} place={place} areas={areas} onChanged={() => { setOpen(''); void load(); }} onOpenSession={onOpenSession} />}
                  </li>
                );
              })}
            </ul>
          )}
        </Plate>
        {candidates.length > 0 && <Found rows={candidates} areas={areas} place={place} onChanged={load} />}
      </div>
      <div>
        {gaps.length > 0 && (
          <Plate title="Not decided">
            <p className="cr-dec-note">Each AI tool makes its own choice here. Decide it yourself, or add a task so that your AI finds what the code already uses and asks you.</p>
            <div className="cr-cv-actions"><AddTask {...decideTask(openAreas, place)} projectId={place.kind === 'project' ? place.id : ''} label={gaps.length === 1 ? 'Add a task for it' : `Add a task for all ${gaps.length}`} /></div>
            <ul className="cr-rows">
              {gaps.map((g) => (
                <li key={g.area}>
                  <div className="cr-row cr-dec-gap">
                    <b>{areaLabel(g.area)}</b>
                    <button type="button" className="cr-link" aria-expanded={form === g.area} aria-label={`Decide ${areaLabel(g.area)}`} onClick={() => setForm(form === g.area ? null : g.area)}>Decide</button>
                    <small>{areaQuestion(g.area)}</small>
                  </div>
                  {form === g.area && <DecideForm area={g.area} place={place} areas={areas} onSaved={saved} onCancel={() => setForm(null)} />}
                </li>
              ))}
            </ul>
          </Plate>
        )}
      </div>
    </div>
  );
}

function DecisionDetail({ d, place, areas, onChanged, onOpenSession }: { d: Decision; place: Place; areas: string[]; onChanged: () => void; onOpenSession: (id: string) => void }) {
  const [mode, setMode] = useState<'change' | 'end' | null>(null);
  const [error, setError] = useState('');
  const wider = sourceOf(d, place) !== '';
  const before = groupOf(d.history, (h) => h.current).get(false) ?? [];
  const end = async () => {
    setError('');
    try { await invalidateKgFact(`${d.scope_key}:${d.area}`, 'decided', d.value); onChanged(); }
    catch { setError('The decision was not ended. Try again.'); }
  };
  return (
    <div className="cr-work-body cr-dec-body">
      <p>{d.why || 'No reason was written.'}</p>
      {(d.by || before.length > 0) && (
        <ul className="cr-dec-past">
          <li><b>{d.value}</b> <small>{[day(d.since) && `since ${day(d.since)}`, d.by && `by ${d.by}`].filter(Boolean).join(', ')}</small></li>
          {before.map((h, i) => <li key={i}><s>{h.value}</s> <small>{[day(h.to) && `until ${day(h.to)}`, h.by && `by ${h.by}`].filter(Boolean).join(', ')}</small></li>)}
        </ul>
      )}
      {mode === 'change' && <DecideForm area={d.area} first={wider ? '' : d.value} place={place} areas={areas} onSaved={onChanged} onCancel={() => setMode(null)} />}
      {mode === 'end' && (
        <div className="cr-dec-form" role="group" aria-label="End this decision">
          <p>Your AI tools stop reading it. The history keeps it.</p>
          <div className="cr-cv-actions"><Button variant="danger" onClick={end}>End the decision</Button><Button variant="ghost" onClick={() => setMode(null)}>Cancel</Button></div>
        </div>
      )}
      {mode === null && (
        <div className="cr-cv-actions">
          <Button onClick={() => setMode('change')}>{wider && place.kind !== 'all' ? `Decide something else for ${place.label}` : 'Change'}</Button>
          {d.source_session && <Button variant="ghost" onClick={() => onOpenSession(d.source_session!)}>Open the conversation</Button>}
          {!wider && <Button variant="ghost" onClick={() => setMode('end')}>No longer true</Button>}
        </div>
      )}
      {error && <p role="alert" className="cr-work-error">{error}</p>}
    </div>
  );
}

/** One form for a new decision, an open area and a change. */
function DecideForm({ area, first = '', place, areas, onSaved, onCancel }: { area?: string; first?: string; place: Place; areas: string[]; onSaved: () => void; onCancel: () => void }) {
  const [topic, setTopic] = useState(area ?? '');
  const [value, setValue] = useState(first);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const ready = !!topic.trim() && !!value.trim();
  const save = async () => {
    if (!ready) return;
    setBusy(true);
    setFailed(false);
    const ok = await recordDecision({ area: topic.trim(), value: value.trim(), reason: reason.trim() || undefined, ...placeArgs(place) }).catch(() => false);
    setBusy(false);
    if (ok) onSaved(); else setFailed(true);
  };
  return (
    <form className="cr-dec-form" data-testid="decide-form" onSubmit={(e) => { e.preventDefault(); void save(); }} onKeyDown={(e) => { if (e.key === 'Escape') onCancel(); }}>
      {area === undefined && (
        <label>
          <span>Area</span>
          <Input autoFocus list="cr-dec-areas" value={topic} onChange={(e) => setTopic(e.target.value)} />
          <datalist id="cr-dec-areas">{areas.map((a) => <option key={a} value={a}>{areaLabel(a)}</option>)}</datalist>
        </label>
      )}
      <label><span>Decision</span><Input autoFocus={area !== undefined} value={value} onChange={(e) => setValue(e.target.value)} /></label>
      <label><span>Reason</span><Input value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      <small>It applies to {place.kind === 'all' ? 'every project' : place.kind === 'folder' ? `every project in the folder ${place.label}` : place.label}.</small>
      <div className="cr-cv-actions">
        <Button type="submit" variant="primary" disabled={busy || !ready}>{busy ? 'Saving…' : 'Save'}</Button>
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
      {failed && <p role="alert" className="cr-work-error">The decision was not saved. Try again.</p>}
    </form>
  );
}

const FIRST = 5;
type Candidate = DecisionsResponse['candidates'][number];

/** Choices that the conversations repeat. They bind nothing until a person confirms them. */
function Found({ rows, areas, place, onChanged }: { rows: Candidate[]; areas: string[]; place: Place; onChanged: () => Promise<void> }) {
  const [all, setAll] = useState(false);
  return (
    <Plate title="Seen in your conversations">
      <p className="cr-dec-note">Your AI tools do not follow these until you confirm them.</p>
      <ul className="cr-rows">
        {(all ? rows : rows.slice(0, FIRST)).map((c) => <li key={c.value}><FoundRow c={c} areas={areas} place={place} onChanged={onChanged} /></li>)}
      </ul>
      {!all && rows.length > FIRST && <button type="button" className="cr-more" onClick={() => setAll(true)}>Show {rows.length - FIRST} more</button>}
    </Plate>
  );
}

function FoundRow({ c, areas, place, onChanged }: { c: Candidate; areas: string[]; place: Place; onChanged: () => Promise<void> }) {
  const [area, setArea] = useState(c.area ?? '');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const act = async (action: 'confirm' | 'discard') => {
    setBusy(true);
    setFailed(false);
    const ok = await resolveCandidate({ value: c.value, action, area: action === 'confirm' ? area : undefined, ...placeArgs(place) }).catch(() => false);
    if (ok) await onChanged(); else setFailed(true);
    setBusy(false);
  };
  return (
    <div className="cr-row cr-dec-found">
      <b>{c.value}</b>
      <small>{plural(c.mentions, 'time')}{day(c.last_seen) && `, last on ${day(c.last_seen)}`}</small>
      <div className="cr-cv-actions">
        <select className="cr-select" value={area} onChange={(e) => setArea(e.target.value)} aria-label={`Area of ${c.value}`}>
          <option value="">Choose an area</option>
          {areas.map((a) => <option key={a} value={a}>{areaLabel(a)}</option>)}
        </select>
        <Button disabled={busy || !area} onClick={() => act('confirm')}>Confirm</Button>
        <Button variant="ghost" disabled={busy} onClick={() => act('discard')}>Not a decision</Button>
      </div>
      {failed && <p role="alert" className="cr-work-error">That was not saved. Try again.</p>}
    </div>
  );
}
