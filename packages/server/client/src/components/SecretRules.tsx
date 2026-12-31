// The rules that find secrets: the reader's own, the built-in ones, and what
// each of them found.
import React, { useCallback, useEffect, useState } from 'react';
import {
  deleteCustomSecretRule, getCustomSecretRules, getSecretsByRule, saveCustomSecretRule, testCustomSecretRule,
  type CustomSecretRule, type SecretRuleRollup, type ServedRulePack,
} from '../services/api';
import { severityOf, SEVERITIES } from '../utils/code-words';
import { secretName } from '../utils/secret-words';
import { Button, Chip, Icon, Input, Plate } from './primitives';
import { plural } from './WorkParts';

const FIRST = 8;

export default function SecretRules() {
  const [own, setOwn] = useState<CustomSecretRule[] | null>(null);
  const [pack, setPack] = useState<ServedRulePack>();
  const [found, setFound] = useState<SecretRuleRollup[]>([]);
  const [failed, setFailed] = useState(false);
  const [edit, setEdit] = useState<number | 'new' | null>(null);
  const [all, setAll] = useState(false);

  const load = useCallback(async () => {
    try {
      const [rules, by] = await Promise.all([getCustomSecretRules(), getSecretsByRule()]);
      setOwn(rules.rules ?? []);
      setPack(rules.pack);
      setFound(by.rules);
      setFailed(false);
    } catch { setFailed(true); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (failed) return <Plate title="The rules did not load"><Button onClick={load}>Try again</Button></Plate>;
  if (!own) return <p role="status" className="cr-cv-quiet">Loading the rules…</p>;
  const builtIn = (pack?.rules ?? []).filter((r) => r.source === 'pack');
  const saved = () => { setEdit(null); void load(); };
  return (
    <div className="cr-cols cr-sec">
      <div>
        <Plate
          title="Your rules" data-testid="own-rules"
          tools={<button type="button" className="cr-link" aria-expanded={edit === 'new'} onClick={() => setEdit(edit === 'new' ? null : 'new')}><Icon name="plus" size={15} />Add a rule</button>}
        >
          {edit === 'new' && <RuleForm onSaved={saved} onCancel={() => setEdit(null)} />}
          {own.length === 0 ? edit !== 'new' && (
            <p className="cr-cv-quiet">Add a rule for keys that only your company uses, such as an internal token with its own prefix.</p>
          ) : (
            <ul className="cr-rows">
              {own.map((r) => {
                const s = severityOf(r.severity);
                return (
                  <li key={r.id}>
                    <div className="cr-row cr-sec-rule">
                      <b>{r.name}</b>
                      <button type="button" className="cr-link" aria-expanded={edit === r.id} aria-label={`Edit ${r.name}`} onClick={() => setEdit(edit === r.id ? null : r.id)}>Edit</button>
                      <small>
                        <Chip kind={s.kind} size="sm">{s.label}</Chip>
                        <span>{!r.enabled ? 'Off' : r.redact ? 'Finds and hides it' : 'Finds it'}</span>
                        {r.description && <span>{r.description}</span>}
                      </small>
                      <code>{r.regex}</code>
                    </div>
                    {edit === r.id && <RuleForm rule={r} onSaved={saved} onCancel={() => setEdit(null)} />}
                  </li>
                );
              })}
            </ul>
          )}
        </Plate>
        {builtIn.length > 0 && (
          <Plate title={`${builtIn.length} built-in rules`} data-testid="built-in-rules">
            <p className="cr-dec-note">Each computer hides what they match before it syncs. They update by themselves.</p>
            <ul className="cr-sec-pack">
              {(all ? builtIn : builtIn.slice(0, 12)).map((r) => <li key={r.name}>{secretName(r.name)}</li>)}
            </ul>
            {builtIn.length > 12 && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${builtIn.length}`}</button>}
          </Plate>
        )}
      </div>
      <div><FoundBy rows={found} /></div>
    </div>
  );
}

function FoundBy({ rows }: { rows: SecretRuleRollup[] }) {
  const [all, setAll] = useState(false);
  const max = Math.max(1, ...rows.map((r) => r.distinctSecrets));
  return (
    <Plate title="What the rules found">
      {rows.length === 0 ? <p className="cr-cv-quiet">No rule has found a secret.</p> : (
        <ul className="cr-rows">
          {(all ? rows : rows.slice(0, FIRST)).map((r) => (
            <li key={`${r.detector}:${r.rule}`} className="cr-row">
              <b>{secretName(r.rule)}</b>
              <em>{r.distinctSecrets.toLocaleString()}</em>
              <small>{plural(r.occurrences, 'time')} in {plural(r.sessions, 'conversation')}</small>
              <small />
              <u><i style={{ width: `${(r.distinctSecrets / max) * 100}%` }} /></u>
            </li>
          ))}
        </ul>
      )}
      {rows.length > FIRST && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${rows.length}`}</button>}
    </Plate>
  );
}

type Tried = Awaited<ReturnType<typeof testCustomSecretRule>>;

function RuleForm({ rule, onSaved, onCancel }: { rule?: CustomSecretRule; onSaved: () => void; onCancel: () => void }) {
  const [v, setV] = useState<Partial<CustomSecretRule>>(rule ?? { name: '', regex: '', severity: 'high', description: '', enabled: 1, redact: 0 });
  const [sample, setSample] = useState('');
  const [tried, setTried] = useState<Tried | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const set = (patch: Partial<CustomSecretRule>) => { setV({ ...v, ...patch }); setTried(null); };
  const ready = !!v.name?.trim() && !!v.regex?.trim();

  const act = async (work: () => Promise<{ ok: boolean; error?: string } | void>) => {
    setBusy(true);
    setError('');
    try {
      const r = await work();
      if (r && !r.ok) setError(r.error || 'The rule was not saved.');
      else onSaved();
    } catch (e) { setError(e instanceof Error ? e.message : 'The rule was not saved.'); }
    finally { setBusy(false); }
  };
  // The server reads `redact` as a boolean when it checks that the pattern is safe.
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    void act(() => saveCustomSecretRule({ ...v, name: v.name?.trim(), enabled: !!v.enabled, redact: !!v.redact } as unknown as Partial<CustomSecretRule>));
  };
  const test = async () => {
    try { setTried(await testCustomSecretRule(sample, v.regex ?? '')); }
    catch { setTried({ ok: false, error: 'The test did not run. Try again.' }); }
  };
  return (
    <form className="cr-dec-form" onSubmit={save} data-testid="rule-form">
      <label>Name<Input value={v.name ?? ''} onChange={(e) => set({ name: e.target.value })} placeholder="Acme internal token" autoFocus /></label>
      <label>Pattern (regular expression)<Input style={{ fontFamily: 'var(--cr-font-mono)', fontSize: 13 }} value={v.regex ?? ''} onChange={(e) => set({ regex: e.target.value })} placeholder="acme_(live|test)_[a-zA-Z0-9]{32}" spellCheck={false} autoCapitalize="off" /></label>
      <label>
        How serious is a leak?
        <select className="cr-select" value={v.severity} onChange={(e) => set({ severity: e.target.value as CustomSecretRule['severity'] })}>
          {SEVERITIES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
        </select>
      </label>
      <label>What it opens (optional)<Input value={v.description ?? ''} onChange={(e) => set({ description: e.target.value })} placeholder="The billing service" /></label>
      <label>Try it on a text (optional)<textarea className="cr-textarea" rows={3} value={sample} onChange={(e) => { setSample(e.target.value); setTried(null); }} placeholder="Paste a made-up example" /></label>
      {sample && v.regex && (
        <div className="cr-sec-try">
          <Button onClick={test}>Test the pattern</Button>
          {tried && <span role="status">{!tried.ok ? tried.error : tried.count === 0 ? 'No match.' : <>{plural(tried.count, 'match', 'matches')}: {tried.matches.slice(0, 5).map((m, i) => <code key={i}>{m.match}</code>)}</>}</span>}
        </div>
      )}
      <label className="cr-switch"><input type="checkbox" role="switch" checked={!!v.redact} onChange={(e) => set({ redact: e.target.checked ? 1 : 0 })} /><i aria-hidden="true" /><span>Hide what it matches before a computer syncs</span></label>
      {rule && <label className="cr-switch"><input type="checkbox" role="switch" checked={!!v.enabled} onChange={(e) => set({ enabled: e.target.checked ? 1 : 0 })} /><i aria-hidden="true" /><span>Use this rule</span></label>}
      {error && <p role="alert" className="cr-work-error">{error}</p>}
      {removing && rule ? (
        <>
          <p>Delete the rule? What it found stays in the list.</p>
          <div className="cr-cv-actions"><Button type="button" variant="danger" disabled={busy} onClick={() => act(() => deleteCustomSecretRule(rule.id))}>Delete the rule</Button><Button type="button" variant="ghost" onClick={() => setRemoving(false)}>Keep it</Button></div>
        </>
      ) : (
        <div className="cr-cv-actions">
          <Button type="submit" variant="primary" disabled={!ready || busy}>{busy ? 'Saving…' : 'Save'}</Button>
          <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
          {rule && <Button type="button" variant="ghost" onClick={() => setRemoving(true)}>Delete</Button>}
        </div>
      )}
    </form>
  );
}
