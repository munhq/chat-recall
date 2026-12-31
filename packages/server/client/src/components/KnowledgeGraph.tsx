// Facts that the conversations hold: a name, a relation and another name. A
// person can search a name, see what connects to it, correct a fact and add one.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { addKgFact, getKgStats, getKgTimeline, invalidateKgFact, queryKgEntity, type KgFact, type KgStats } from '../services/api';
import { useUrlState } from '../services/url-state';
import ForceGraph from './ForceGraph';
import { Button, Input, Plate } from './primitives';

const PAGE = 25;
const GRAPH_LIMIT = 60;
const LAYOUT = { kRepFactor: 0.95, kSpring: 0.02, springLenFactor: 1.4, center: 0.003, initialRadius: 0.34 };

/** The decisions have their own page. */
const OWN_PAGE = new Set(['decided', 'because']);
const relation = (p: string): string => p.replace(/[_-]/g, ' ');
const when = (v: number | string | null | undefined): string => {
  const ms = typeof v === 'number' ? v : v ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }) : '';
};

interface FactsProps {
  /** The project page opens the facts of its project. */
  entity?: string;
  onOpenSession: (id: string) => void;
}

export default function KnowledgeGraph({ entity, onOpenSession }: FactsProps) {
  const [stats, setStats] = useState<KgStats | null>(null);
  const [name, setName] = useUrlState('name', entity ?? '', { push: true, clearOnUnmount: true });
  const [text, setText] = useState('');
  const [facts, setFacts] = useState<KgFact[] | null>(null);
  const [count, setCount] = useState(PAGE);

  const load = useCallback(async () => {
    const r = name ? (await queryKgEntity(name, { direction: 'both' })).facts : (await getKgTimeline(undefined, 200)).entries;
    setFacts((r ?? []).filter((f) => !OWN_PAGE.has(f.predicate)));
  }, [name]);
  useEffect(() => { setFacts(null); setCount(PAGE); load().catch(() => setFacts([])); }, [load]);
  useEffect(() => { getKgStats().then(setStats).catch(() => { /* The list works without the total. */ }); }, []);
  const go = (n: string) => { setName(n); setText(''); };

  const shown = facts?.slice(0, count) ?? [];
  return (
    <>
      <form className="cr-find-more" onSubmit={(e) => { e.preventDefault(); if (text.trim()) go(text.trim()); }}>
        <Input icon="search" aria-label="Find a tool, a project or a person" placeholder="Find a tool, a project or a person" value={text} onChange={(e) => setText(e.target.value)} onClear={() => setText('')} />
        <Button type="submit" variant="primary" disabled={!text.trim()}>Find</Button>
        {name && <Button variant="ghost" onClick={() => setName('')}>All facts</Button>}
      </form>
      {name && facts && facts.length > 0 && (
        <Plate title={name} caption={facts.length > GRAPH_LIMIT ? `The picture shows ${GRAPH_LIMIT} of ${facts.length} facts.` : 'A dashed line is a fact that ended. Select a name to see its facts.'}>
          <Graph center={name} facts={facts} onPick={go} />
        </Plate>
      )}
      <Plate
        title={name ? `Facts about ${name}` : 'New facts'}
        caption={!name && stats && stats.current_facts > 0 ? `${stats.current_facts.toLocaleString()} facts about ${stats.entities.toLocaleString()} names, read from your conversations.` : undefined}
      >
        {facts === null ? <p role="status" className="cr-cv-quiet">Loading the facts…</p> : facts.length === 0 ? (
          <p className="cr-cv-quiet">{name ? `No fact names ${name}. Try a shorter name.` : 'Facts appear here after your conversations sync.'}</p>
        ) : (
          <ul className="cr-rows">
            {shown.map((f, i) => <li key={`${f.subject}|${f.predicate}|${f.object}|${i}`}><FactRow f={f} name={name} onPick={go} onChanged={load} onOpenSession={onOpenSession} /></li>)}
          </ul>
        )}
        {facts && facts.length > count && <button type="button" className="cr-more" onClick={() => setCount(count + PAGE)}>Show more</button>}
      </Plate>
      <AddFact subject={name} onAdded={load} />
    </>
  );
}

function FactRow({ f, name, onPick, onChanged, onOpenSession }: { f: KgFact; name: string; onPick: (n: string) => void; onChanged: () => Promise<void>; onOpenSession: (id: string) => void }) {
  const [state, setState] = useState<'busy' | 'failed' | null>(null);
  const ended = f.current === false || f.valid_to != null;
  const end = async () => {
    setState('busy');
    try { await invalidateKgFact(f.subject, f.predicate, f.object); await onChanged(); setState(null); }
    catch { setState('failed'); }
  };
  const word = (n: string) => (n === name ? <b>{n}</b> : <button type="button" className="cr-link" onClick={() => onPick(n)}>{n}</button>);
  return (
    <div className="cr-row cr-fact">
      <span data-ended={ended ? '' : undefined}>{word(f.subject)} <i>{relation(f.predicate)}</i> {word(f.object)}</span>
      <small>{ended ? `ended ${when(f.valid_to)}` : when(f.valid_from)}</small>
      <span className="cr-fact-act">
        {f.source_session && <button type="button" className="cr-link" onClick={() => onOpenSession(f.source_session!)}>Source</button>}
        {!ended && <button type="button" className="cr-link" disabled={state === 'busy'} aria-label={`Not true: ${f.subject} ${relation(f.predicate)} ${f.object}`} onClick={end}>Not true</button>}
      </span>
      {state === 'failed' && <p role="alert" className="cr-work-error">The fact was not changed. Try again.</p>}
    </div>
  );
}

function AddFact({ subject, onAdded }: { subject: string; onAdded: () => Promise<void> }) {
  const empty = { subject, predicate: '', object: '' };
  const [f, setF] = useState(empty);
  const [state, setState] = useState<'busy' | 'failed' | 'added' | null>(null);
  useEffect(() => { setF((v) => ({ ...v, subject })); }, [subject]);
  const ready = !!(f.subject.trim() && f.predicate.trim() && f.object.trim());
  const add = async () => {
    if (!ready) return;
    setState('busy');
    try { await addKgFact(f.subject.trim(), f.predicate.trim(), f.object.trim()); setF(empty); setState('added'); await onAdded(); }
    catch { setState('failed'); }
  };
  const field = (key: keyof typeof f, label: string, example: string) => (
    <label><span>{label}</span><Input value={f[key]} placeholder={example} onChange={(e) => { setF({ ...f, [key]: e.target.value }); setState(null); }} /></label>
  );
  return (
    <Plate title="Add a fact" caption="A new fact with the same name and relation replaces the old one.">
      <form className="cr-fact-add" onSubmit={(e) => { e.preventDefault(); void add(); }}>
        {field('subject', 'Name', 'example-app')}
        {field('predicate', 'Relation', 'uses')}
        {field('object', 'Other name', 'postgres')}
        <Button type="submit" disabled={!ready || state === 'busy'}>Add</Button>
      </form>
      {state === 'failed' && <p role="alert" className="cr-work-error">The fact was not saved. Try again.</p>}
      {state === 'added' && <p role="status" className="cr-work-ok">The fact is saved.</p>}
    </Plate>
  );
}

function Graph({ center, facts, onPick }: { center: string; facts: KgFact[]; onPick: (n: string) => void }) {
  const { nodes, edges } = useMemo(() => {
    const names = new Set([center]);
    const lines = facts.slice(0, GRAPH_LIMIT).flatMap((f) => {
      const other = f.direction === 'incoming' ? f.subject : f.object;
      if (!other || other === center) return [];
      names.add(other);
      const ended = f.current === false;
      return [{ from: f.direction === 'incoming' ? other : center, to: f.direction === 'incoming' ? center : other, label: relation(f.predicate), color: 'var(--cr-fg-3)', width: 1.2, opacity: ended ? 0.4 : 0.7, dashed: ended }];
    });
    return {
      edges: lines,
      nodes: [...names].map((id) => {
        const mid = id === center;
        return {
          id, label: id, r: mid ? 13 : 8, fill: mid ? 'var(--cr-brand-500)' : 'var(--cr-cat-1)', opacity: 1,
          labelSize: mid ? 14 : 12.5, labelColor: mid ? 'var(--cr-fg-1)' : 'var(--cr-fg-2)', labelGap: 5, clickable: !mid,
        };
      }),
    };
  }, [center, facts]);
  return <ForceGraph nodes={nodes} edges={edges} onNode={onPick} resetKey={center} layout={LAYOUT} />;
}
