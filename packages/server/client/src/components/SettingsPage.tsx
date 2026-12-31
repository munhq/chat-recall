// Settings: what each computer sends, what the server keeps, and where the
// alerts go. Every control here acts on this server; the computers read the
// sync rules at the start of each sync.
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  deleteProjectData, getAlertConfig, getMemoryStatus, getRetention, getSyncConfig, getSyncSources, getTombstones, restoreConversations,
  saveSyncConfig, setAlertConfig, setRetention, testAlertWebhook,
  type MemoryStatus, type ReportedSource, type RetentionState, type TenantSyncConfig, type Tombstone,
} from '../services/api';
import { TOOLS } from '../services/tools';
import { useUrlState } from '../services/url-state';
import { projectAddress } from '../utils/code-words';
import { DATA_KINDS, deletionsOf, foldersByComputer, projectsOf, sameRules, toolLabel } from '../utils/settings-words';
import { Button, Chip, Input, Page, Plate, Tabs } from './primitives';
import { CopyPrompt, plural, since } from './WorkParts';

const VIEWS = [{ value: 'sync', label: 'What syncs' }, { value: 'stored', label: 'Stored data' }, { value: 'alerts', label: 'Alerts' }];
const ADD_FOLDER = 'npx chat-recall sources add <folder>';

interface PageProps { tree: Parameters<typeof projectsOf>[0]; onOpenView: (view: 'tasks' | 'security' | 'team' | 'account') => void; views: ReadonlySet<string> }

const failure = (e: unknown, words: string) => (e instanceof Error && e.message ? e.message : words);
const without = (list: string[], v: string) => list.filter((x) => x !== v);
const withOne = (list: string[], v: string) => (list.includes(v) ? list : [...list, v]);

export default function SettingsPage({ tree, onOpenView, views }: PageProps) {
  const [show, setShow] = useUrlState('show', 'sync', { valid: (v) => VIEWS.some((o) => o.value === v), clearOnUnmount: true });
  const [saved, setSaved] = useState<TenantSyncConfig | null>(null);
  const [draft, setDraft] = useState<TenantSyncConfig | null>(null);
  const [state, setState] = useState<'saving' | 'saved' | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    setError('');
    getSyncConfig().then((c) => {
      const full = { ...c, excludeSources: c.excludeSources ?? [], approveSources: c.approveSources ?? [], excludeKinds: c.excludeKinds ?? [] };
      setSaved(full);
      setDraft(full);
    }).catch((e) => setError(failure(e, 'The sync rules did not load.')));
  }, []);
  useEffect(load, [load]);
  const dirty = !!saved && !!draft && !sameRules(saved, draft);

  useEffect(() => {
    if (!dirty) return;
    const stay = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', stay);
    return () => window.removeEventListener('beforeunload', stay);
  }, [dirty]);

  const save = async (rules = draft) => {
    if (!rules) return;
    setState('saving');
    setError('');
    try {
      const next = await saveSyncConfig(rules);
      setSaved(next);
      setDraft(next);
      setState('saved');
    } catch (e) {
      setState(null);
      setError(failure(e, 'The rules were not saved.'));
    }
  };
  const change = (part: Partial<TenantSyncConfig>) => { setState(null); setDraft((d) => (d ? { ...d, ...part } : d)); };

  return (
    <Page
      title="Settings"
      data-testid="settings-page"
      tools={show === 'sync' && draft && (
        <div className="cr-set-save">
          {state === 'saved' && !dirty && <span role="status">Saved. Each computer uses it at its next sync.</span>}
          <Button variant="primary" disabled={!dirty || state === 'saving'} onClick={() => void save()} data-testid="settings-save">{state === 'saving' ? 'Saving…' : 'Save'}</Button>
        </div>
      )}
    >
      <Tabs label="Settings" options={VIEWS} value={show} onChange={setShow} />
      {error && <p role="alert" className="cr-work-error">{error} {!draft && <button type="button" className="cr-link" onClick={load}>Try again</button>}</p>}
      {show === 'sync' && (draft
        ? <SyncRules rules={draft} tree={tree} onChange={change} />
        : !error && <p role="status" className="cr-cv-quiet">Loading…</p>)}
      {show === 'stored' && <Stored tree={tree} rules={saved} onStopSync={(path) => (saved ? save({ ...(draft ?? saved), excludeProjects: withOne((draft ?? saved).excludeProjects, path) }) : Promise.resolve())} />}
      {show === 'alerts' && <Alerts />}
      {show === 'sync' && (
        <Plate title="Settings on other pages">
          <ul className="cr-rows">
            {views.has('tasks') && <Elsewhere label="Which problems become tasks" page="Tasks" onOpen={() => onOpenView('tasks')} />}
            {views.has('security') && <Elsewhere label="Your own secret rules" page="Security" onOpen={() => onOpenView('security')} />}
            {views.has('team') && <Elsewhere label="The projects your team can read" page="Team" onOpen={() => onOpenView('team')} />}
            {views.has('account') && <Elsewhere label="Your plan, password, computers and export" page="Account" onOpen={() => onOpenView('account')} />}
          </ul>
        </Plate>
      )}
      {show === 'sync' && dirty && (
        <div className="cr-set-bar" role="region" aria-label="Changes that are not saved">
          <span>Changes not saved</span>
          <Button onClick={() => setDraft(saved)}>Undo</Button>
          <Button variant="primary" disabled={state === 'saving'} onClick={() => void save()}>{state === 'saving' ? 'Saving…' : 'Save'}</Button>
        </div>
      )}
    </Page>
  );
}

function Elsewhere({ label, page, onOpen }: { label: string; page: string; onOpen: () => void }) {
  return <li className="cr-row cr-set-row"><b>{label}</b><button type="button" className="cr-link" onClick={onOpen}>{page}</button></li>;
}

function Switch({ on, label, note, onChange }: { on: boolean; label: string; note?: string; onChange: (on: boolean) => void }) {
  return (
    <label className="cr-switch cr-set-switch">
      <span>{label}{note && <small>{note}</small>}</span>
      <input type="checkbox" role="switch" checked={on} onChange={(e) => onChange(e.target.checked)} /><i aria-hidden="true" />
    </label>
  );
}

function SyncRules({ rules, tree, onChange }: { rules: TenantSyncConfig; tree: PageProps['tree']; onChange: (part: Partial<TenantSyncConfig>) => void }) {
  const [sources, setSources] = useState<ReportedSource[] | null>(null);
  const [memory, setMemory] = useState<MemoryStatus | null>(null);
  const [path, setPath] = useState('');
  useEffect(() => {
    getSyncSources().then((r) => setSources(r.sources ?? [])).catch(() => setSources([]));
    getMemoryStatus().then(setMemory).catch(() => { /* the counts are an extra */ });
  }, []);
  const off = { sources: new Set(rules.excludeSources), tools: new Set<string>(rules.excludeTools), kinds: new Set<string>(rules.excludeKinds) };
  const approved = new Set(rules.approveSources);
  const isOff = (s: ReportedSource) => off.sources.has(s.id);
  const isNew = (s: ReportedSource) => s.decision === 'pending' && !approved.has(s.id) && !isOff(s);
  const asked = (sources ?? []).filter(isNew);
  const computers = foldersByComputer((sources ?? []).filter((s) => !isNew(s)));
  const approve = (id: string) => onChange({ approveSources: withOne(rules.approveSources, id), excludeSources: without(rules.excludeSources, id) });
  const decline = (id: string) => onChange({ excludeSources: withOne(rules.excludeSources, id), approveSources: without(rules.approveSources, id) });
  const projects = projectsOf(tree).filter((p) => p.path && !rules.excludeProjects.includes(p.path));
  const leaveOut = (p: string) => { if (p.trim()) onChange({ excludeProjects: withOne(rules.excludeProjects, p.trim()) }); setPath(''); };

  return (
    <div className="cr-cols">
      <div>
        {asked.length > 0 && (
          <Plate title={asked.length === 1 ? 'A new folder waits for you' : `${asked.length} new folders wait for you`} data-testid="settings-new-folders">
            <p className="cr-dec-note">A computer found AI conversations here. It sends nothing from a folder until you choose.</p>
            <ul className="cr-rows">
              {asked.map((s) => (
                <li key={`${s.device} ${s.id}`} className="cr-row cr-set-ask">
                  <b><code>{s.path}</code></b>
                  <small>{[toolLabel(s.tool), s.device, s.sessions > 0 && plural(s.sessions, 'conversation')].filter(Boolean).join(', ')}</small>
                  <div className="cr-cv-actions"><Button size="sm" variant="primary" onClick={() => approve(s.id)}>Sync it</Button><Button size="sm" onClick={() => decline(s.id)}>Keep it out</Button></div>
                </li>
              ))}
            </ul>
          </Plate>
        )}
        <Plate title="Folders on your computers" data-testid="settings-folders">
          {!sources ? <p role="status" className="cr-cv-quiet">Loading…</p> : computers.length === 0 && <p className="cr-cv-quiet">No computer has synced yet.</p>}
          {computers.map((c) => (
            <section key={c.name} className="cr-set-group">
              {computers.length > 1 && <h3>{c.name || 'Unnamed computer'}</h3>}
              {c.folders.map((s) => <Switch key={s.id} on={!isOff(s) && (s.decision !== 'declined' || approved.has(s.id))} label={s.path} note={[toolLabel(s.tool), s.sessions > 0 && plural(s.sessions, 'conversation')].filter(Boolean).join(', ')} onChange={(on) => (on ? approve(s.id) : decline(s.id))} />)}
            </section>
          ))}
          <div className="cr-set-add">
            <p className="cr-dec-note">Is a folder missing, for example a second Claude account? Run this on that computer:</p>
            <div className="cr-set-cmd"><code>{ADD_FOLDER}</code><CopyPrompt text={ADD_FOLDER} label="Copy" variant="secondary" /></div>
          </div>
        </Plate>
        <Plate title="Projects to leave out" data-testid="settings-projects">
          <p className="cr-dec-note">Nothing from these folders is sent. Part of a path is enough: <code>/work/</code> covers every folder below it.</p>
          {rules.excludeProjects.length > 0 && (
            <ul className="cr-rows">
              {rules.excludeProjects.map((p) => (
                <li key={p} className="cr-row cr-set-row"><b><code>{p}</code></b><button type="button" className="cr-link" aria-label={`Sync ${p} again`} onClick={() => onChange({ excludeProjects: without(rules.excludeProjects, p) })}>Sync again</button></li>
              ))}
            </ul>
          )}
          <form className="cr-team-form" onSubmit={(e) => { e.preventDefault(); leaveOut(path); }}>
            <Input aria-label="Folder to leave out" placeholder="/home/user/code/example" value={path} onChange={(e) => setPath(e.target.value)} />
            <Button type="submit" disabled={!path.trim()}>Leave out</Button>
          </form>
          {projects.length > 0 && (
            <select className="cr-select cr-set-pick" aria-label="Choose a project to leave out" value="" onChange={(e) => leaveOut(e.target.value)}>
              <option value="">Or choose a project</option>
              {projects.map((p) => <option key={p.id} value={p.path}>{projectAddress(p.id)}</option>)}
            </select>
          )}
        </Plate>
      </div>
      <div>
        <Plate title="AI tools" data-testid="settings-tools">
          {TOOLS.map((t) => (
            <Switch key={t.id} on={!off.tools.has(t.id)} label={t.label} note={count(memory?.bySourceAndTool?.session?.[t.id], 'conversation')}
              onChange={(on) => onChange({ excludeTools: on ? without(rules.excludeTools, t.id) : withOne(rules.excludeTools, t.id) })} />
          ))}
        </Plate>
        <Plate title="Kinds of data" data-testid="settings-kinds">
          {DATA_KINDS.map((k) => (
            <Switch key={k.id} on={!off.kinds.has(k.id)} label={k.label} note={k.note ?? count(memory?.bySourceType?.[k.id]?.items, k.one)}
              onChange={(on) => onChange({ excludeKinds: on ? without(rules.excludeKinds, k.id) : withOne(rules.excludeKinds, k.id) })} />
          ))}
          <p className="cr-dec-note">Turning something off stops new uploads. What is stored already stays until you delete it.</p>
        </Plate>
      </div>
    </div>
  );
}

const count = (n: number | undefined, one: string) => (n ? `${plural(n, one)} stored` : undefined);

function Stored({ tree, rules, onStopSync }: { tree: PageProps['tree']; rules: TenantSyncConfig | null; onStopSync: (path: string) => Promise<void> }) {
  const projects = projectsOf(tree);
  const [pick, setPick] = useState('');
  const [stop, setStop] = useState(true);
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState('');
  const [error, setError] = useState('');
  const [deleted, setDeleted] = useState<{ total: number; rows: Tombstone[] } | null>(null);
  const loadDeleted = useCallback(() => { getTombstones(5000).then((r) => setDeleted({ total: r.total, rows: r.tombstones })).catch(() => setDeleted(null)); }, []);
  useEffect(loadDeleted, [loadDeleted]);
  const project = projects.find((p) => p.id === pick);
  const canStop = !!project?.path && !!rules && !rules.excludeProjects.includes(project.path);

  const remove = async () => {
    if (!project) return;
    setBusy(true);
    setError('');
    try {
      if (stop && canStop) await onStopSync(project.path!);
      const r = await deleteProjectData(project.id);
      setDone(`${plural(r.deleted, 'conversation')} of ${projectAddress(project.id)} deleted.`);
      setPick('');
      setAsk(false);
      loadDeleted();
    } catch (e) {
      setError(failure(e, 'The project was not deleted.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="cr-cols">
      <div>
        <Plate title="Delete a project" data-testid="settings-delete-project">
          <p className="cr-dec-note">This deletes its conversations from the server. The files on your computers stay.</p>
          <select className="cr-select cr-set-pick" aria-label="Project to delete" value={pick} onChange={(e) => { setPick(e.target.value); setAsk(false); setDone(''); }}>
            <option value="">Choose a project</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{projectAddress(p.id)} ({p.count.toLocaleString()})</option>)}
          </select>
          {project && canStop && <Switch on={stop} label="Also stop its sync" note="Without this, new conversations of the project arrive again." onChange={setStop} />}
          {project && !ask && <Button variant="danger" onClick={() => setAsk(true)}>Delete the project</Button>}
          {project && ask && (
            <div className="cr-set-warn" role="alert">
              <p>Delete {plural(project.count, 'conversation')} of {projectAddress(project.id)} from the server?</p>
              <div className="cr-cv-actions"><Button variant="danger" disabled={busy} onClick={() => void remove()}>{busy ? 'Deleting…' : 'Yes, delete them'}</Button><Button disabled={busy} onClick={() => setAsk(false)}>Cancel</Button></div>
            </div>
          )}
          {done && <p role="status" className="cr-set-done">{done}</p>}
          {error && <p role="alert" className="cr-work-error">{error}</p>}
        </Plate>
        <Retention />
      </div>
      <div><Deleted data={deleted} onRestored={loadDeleted} /></div>
    </div>
  );
}

function Deleted({ data, onRestored }: { data: { total: number; rows: Tombstone[] } | null; onRestored: () => void }) {
  const [busy, setBusy] = useState(0);
  const [done, setDone] = useState(0);
  const [error, setError] = useState('');
  const groups = useMemo(() => deletionsOf(data?.rows ?? []), [data]);
  const restore = async (at: number, ids: string[]) => {
    setBusy(at);
    setError('');
    try {
      setDone(await restoreConversations(ids));
      onRestored();
    } catch (e) {
      setError(failure(e, 'The change was not saved.'));
    } finally {
      setBusy(0);
    }
  };
  return (
    <Plate title="Deleted conversations" data-testid="settings-deleted">
      <p className="cr-dec-note">A sync does not bring these back. You can allow a deletion to return, if a computer still has the files.</p>
      {!data || groups.length === 0 ? <p className="cr-cv-quiet">Nothing is deleted.</p> : (
        <ul className="cr-rows">
          {groups.slice(0, 10).map((g) => (
            <li key={g.at} className="cr-row cr-set-row">
              <b>{plural(g.ids.length, 'conversation')}</b>
              <button type="button" className="cr-link" disabled={busy !== 0} onClick={() => void restore(g.at, g.ids)}>{busy === g.at ? 'Saving…' : 'Allow again'}</button>
              <small title={new Date(g.at).toLocaleString()}>Deleted {since(g.at)}</small>
            </li>
          ))}
        </ul>
      )}
      {done > 0 && (
        <div role="status" className="cr-set-add">
          <p className="cr-dec-note">{plural(done, 'conversation')} can return. To send them now, run this on the computer that has them:</p>
          <div className="cr-set-cmd"><code>npx chat-recall index --force</code><CopyPrompt text="npx chat-recall index --force" label="Copy" variant="secondary" /></div>
        </div>
      )}
      {error && <p role="alert" className="cr-work-error">{error}</p>}
    </Plate>
  );
}

function Retention() {
  const [now, setNow] = useState<RetentionState | null>(null);
  const [days, setDays] = useState('');
  const [price, setPrice] = useState<{ days: number; n: number } | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState('');
  const [error, setError] = useState('');
  useEffect(() => { getRetention().then((r) => { setNow(r); setDays(r.days ? String(r.days) : ''); }).catch((e) => setError(failure(e, 'The time limit did not load.'))); }, []);
  const n = Number(days);
  const valid = !!now && days !== '' && Number.isInteger(n) && n >= now.min && n <= now.max && n !== now.days;
  useEffect(() => {
    if (!valid) return;
    let on = true;
    const timer = window.setTimeout(() => { getRetention(n).then((r) => { if (on) setPrice({ days: n, n: r.wouldDelete }); }).catch((e) => { if (on) setError(failure(e, 'The count did not load.')); }); }, 400);
    return () => { on = false; window.clearTimeout(timer); };
  }, [n, valid]);
  const known = valid && price?.days === n ? price.n : null;
  const save = async (value: number) => {
    setBusy(true);
    setError('');
    try {
      await setRetention(value, true);
      const r = await getRetention();
      setNow(r);
      setDays(r.days ? String(r.days) : '');
      setAgreed(false);
      setDone('Saved.');
    } catch (e) {
      setError(failure(e, 'The time limit was not saved.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Plate title="Delete old conversations" data-testid="settings-retention">
      <p className="cr-dec-note">{!now ? 'Loading…' : now.days ? `Conversations older than ${now.days} days are deleted.` : 'Off. The server keeps every conversation.'}</p>
      {now && (
        <form className="cr-set-days" onSubmit={(e) => { e.preventDefault(); if (known !== null) void save(n); }}>
          <label htmlFor="keep-days">Delete after</label>
          <Input id="keep-days" inputMode="numeric" placeholder={String(now.min)} value={days} onChange={(e) => { setDays(e.target.value); setAgreed(false); setDone(''); }} />
          <span>days</span>
          <Button type="submit" variant={known ? 'danger' : 'primary'} disabled={busy || known === null || (known > 0 && !agreed)}>{busy ? 'Saving…' : 'Save'}</Button>
          {now.days > 0 && <Button disabled={busy} onClick={() => void save(0)}>Keep everything</Button>}
        </form>
      )}
      {now && days !== '' && !valid && n !== now.days && <p className="cr-cv-quiet">Use a whole number from {now.min} to {now.max.toLocaleString()}.</p>}
      {known !== null && known > 0 && (
        <div className="cr-set-warn" role="alert">
          <p>This deletes {plural(known, 'conversation')} now, and then each one that gets older than {n} days. You get a conversation back only if a computer still has its file.</p>
          <label className="cr-set-agree"><input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} /> Delete them</label>
        </div>
      )}
      {known === 0 && <p className="cr-cv-quiet">Nothing is older than {n} days today.</p>}
      {done && <p role="status" className="cr-set-done">{done}</p>}
      {error && <p role="alert" className="cr-work-error">{error}</p>}
    </Plate>
  );
}

function Alerts() {
  const [saved, setSaved] = useState<string | null>(null);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => { getAlertConfig().then((c) => { setSaved(c.webhookUrl); setUrl(c.webhookUrl); }).catch((e) => setNote({ ok: false, text: failure(e, 'The address did not load.') })); }, []);
  const run = async (kind: 'save' | 'test') => {
    setBusy(kind);
    setNote(null);
    try {
      if (kind === 'save') {
        const r = await setAlertConfig(url.trim());
        setSaved(r.webhookUrl);
        setUrl(r.webhookUrl);
        setNote({ ok: true, text: r.webhookUrl ? 'Saved.' : 'Saved. Alerts are off.' });
      } else {
        const r = await testAlertWebhook(url.trim());
        setNote(r.ok ? { ok: true, text: 'The test message arrived.' } : { ok: false, text: `The test message did not arrive (${r.error || r.status}).` });
      }
    } catch (e) {
      setNote({ ok: false, text: failure(e, 'The address was not saved.') });
    } finally {
      setBusy(null);
    }
  };
  return (
    <Plate title="When a secret still works" tools={saved !== null && <Chip size="sm" kind={saved ? 'ok' : 'neutral'}>{saved ? 'On' : 'Off'}</Chip>} data-testid="settings-alerts">
      <p className="cr-dec-note">We send a message to Slack or Discord when we find a key in a conversation and the key still works. The message shows only its last characters.</p>
      <form className="cr-set-alert" onSubmit={(e) => { e.preventDefault(); void run('save'); }}>
        <label htmlFor="alert-url">Webhook address</label>
        <Input id="alert-url" type="url" placeholder="https://hooks.slack.com/services/…" value={url} onChange={(e) => { setUrl(e.target.value); setNote(null); }} />
        <div className="cr-cv-actions">
          <Button type="submit" variant="primary" disabled={busy !== null || saved === null || url.trim() === saved}>{busy === 'save' ? 'Saving…' : 'Save'}</Button>
          <Button disabled={busy !== null || !url.trim()} onClick={() => void run('test')}>{busy === 'test' ? 'Sending…' : 'Send a test'}</Button>
        </div>
      </form>
      {note && <p role={note.ok ? 'status' : 'alert'} className={note.ok ? 'cr-set-done' : 'cr-work-error'}>{note.text}</p>}
    </Plate>
  );
}
