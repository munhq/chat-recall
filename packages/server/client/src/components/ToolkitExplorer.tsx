// The skills, servers, commands and files that the AI tools use: which tool has
// what on each computer, and one press to give it to another tool.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  browseToolkit, DEVICE_OFFLINE_MS, enqueueSyncIntent, FeatureGateError, getToolkitMatrix, listSyncIntents, removeToolkitItem,
  type RemovableSyncType, type SyncIntentBody, type SyncIntentRow, type SyncTool, type SyncType, type ToolkitMatrix,
} from '../services/api';
import { useUrlState } from '../services/url-state';
import {
  aboutOf, addRequest, aKind, cellState, computerName, describeChange, itemsOf, kindOf, KINDS, matrixFromRows, missingOn, NEW_PROMPT, toolName, toolsInUse,
  type About, type CellState, type Item, type Kind,
} from '../utils/toolkit-words';
import { Button, Chip, Icon, Input, Page, Plate, SegmentedControl, Tabs, ToolBadge } from './primitives';
import { CopyPrompt, plural, PromptText, since } from './WorkParts';
import { groupOf } from '../utils/group';
import { pollWhileVisible } from '../utils/poll';

const FIRST = 40;
const POLL_MS = 5_000;

export default function ToolkitExplorer({ serverMode = false }: { serverMode?: boolean }) {
  const [kindId, setKind] = useUrlState('kind', 'skill', { valid: (v) => KINDS.some((k) => k.id === v), clearOnUnmount: true });
  const [device, setDevice] = useUrlState('computer', '', { clearOnUnmount: true });
  const kind = kindOf(kindId);
  const [served, setServed] = useState<ToolkitMatrix | null>(null);
  const [gate, setGate] = useState<FeatureGateError | null>(null);
  const [failed, setFailed] = useState(false);
  const [rows, setRows] = useState<Partial<Record<Kind, About[]>>>({});
  const [intents, setIntents] = useState<SyncIntentRow[]>([]);

  const load = useCallback(async () => {
    try { setServed(await getToolkitMatrix()); setGate(null); setFailed(false); }
    catch (e) { if (e instanceof FeatureGateError) setGate(e); else setFailed(true); }
  }, []);
  const loadIntents = useCallback(async () => setIntents(await listSyncIntents(100)), []);
  useEffect(() => { void load(); void loadIntents(); }, [load, loadIntents]);
  useEffect(() => {
    let on = true;
    browseToolkit(kind.id, { limit: 1000 })
      .then((r) => { if (on) setRows((all) => ({ ...all, [kind.id]: r.map((x) => aboutOf(kind.id, x)) })); })
      .catch(() => { if (on) setRows((all) => ({ ...all, [kind.id]: [] })); });
    return () => { on = false; };
  }, [kind.id]);

  // A request waits for a computer to take it. The page looks until none waits.
  const waiting = intents.filter((i) => i.status === 'pending').length;
  useEffect(() => {
    if (waiting === 0) return;
    return pollWhileVisible(() => Promise.all([loadIntents(), load()]), POLL_MS);
  }, [waiting, load, loadIntents]);

  const about = rows[kind.id];
  const matrix = useMemo(() => served ?? (gate && kind.shared && about ? matrixFromRows(kind.id as SyncType, about) : null), [served, gate, kind, about]);
  const computers = useMemo(() => [...(matrix?.devices ?? [])].sort((a, b) => (matrix?.deviceMeta?.[b]?.lastSeenAt ?? 0) - (matrix?.deviceMeta?.[a]?.lastSeenAt ?? 0)), [matrix]);
  const here = computers.includes(device) ? device : computers[0] ?? 'local';

  const send = async (body: SyncIntentBody): Promise<string> => {
    const r = await enqueueSyncIntent(body);
    await loadIntents();
    return r.ok ? '' : r.error || 'The request was not saved. Try again.';
  };
  const remove = async (name: string, on: string, tool: SyncTool): Promise<string> => {
    const type = kind.id as RemovableSyncType;
    if (serverMode) return send({ kind: 'remove', artifactType: type, name, toTool: tool, deviceId: on === 'local' ? null : on });
    const r = await removeToolkitItem(type, name, tool);
    await load();
    return r.ok ? '' : r.error || 'It was not removed. Try again.';
  };

  return (
    <Page title="Skills & tools" lead="What each of your AI tools can use, on each computer." data-testid="toolkit-page">
      <Tabs label="Kind" value={kind.id} onChange={setKind} options={KINDS.map((k) => ({ value: k.id, label: k.label }))} />
      {failed && !served ? <Plate title="Your tools did not load"><Button onClick={load}>Try again</Button></Plate> : (
        <div className={gate ? 'cr-kit' : 'cr-cols cr-kit'}>
          <div>
            {gate && <Offer gate={gate} />}
            {!kind.shared ? <OwnList kind={kind.id} rows={about} />
              : !matrix ? <p role="status" className="cr-cv-quiet">Loading…</p>
                : (
                  <Shared
                    key={kind.id} kind={kind.id as SyncType} matrix={matrix} device={here} computers={computers} about={about ?? []} intents={intents} locked={!!gate}
                    onDevice={(d) => setDevice(d === computers[0] ? '' : d)} onSend={send} onRemove={remove}
                  />
                )}
          </div>
          {served && (
            <div>
              <Computers matrix={served} computers={computers} intents={intents} onSend={send} />
              <Changes rows={intents} />
            </div>
          )}
        </div>
      )}
    </Page>
  );
}

function Offer({ gate }: { gate: FeatureGateError }) {
  const plan = gate.requires ? gate.requires.charAt(0).toUpperCase() + gate.requires.slice(1) : 'a paid';
  return (
    <Plate title="Write it once, use it in every tool" data-testid="toolkit-offer">
      <p className="cr-dec-note">With {plan === 'a paid' ? 'a paid plan' : `the ${plan} plan`}, one press gives a skill or a server to your other tools, on each of your computers. The list below stays yours on every plan.</p>
      <div className="cr-cv-actions"><Button variant="primary" onClick={() => { window.location.href = gate.upgradeUrl || '/?view=account'; }}>See the plans</Button></div>
    </Plate>
  );
}

interface SharedProps {
  kind: SyncType; matrix: ToolkitMatrix; device: string; computers: string[]; about: About[]; intents: SyncIntentRow[]; locked: boolean;
  onDevice: (d: string) => void;
  onSend: (b: SyncIntentBody) => Promise<string>;
  onRemove: (name: string, device: string, tool: SyncTool) => Promise<string>;
}

function Shared({ kind, matrix, device, computers, about, intents, locked, onDevice, onSend, onRemove }: SharedProps) {
  const [state, setState] = useUrlState('state', 'all', { valid: (v) => v === 'all' || v === 'missing', clearOnUnmount: true });
  const [text, setText] = useUrlState('find', '', { clearOnUnmount: true });
  const [open, setOpen] = useUrlState('item', '', { clearOnUnmount: true });
  const [all, setAll] = useState(false);
  const [panel, setPanel] = useState<'new' | 'share' | null>(null);
  const [error, setError] = useState('');
  const k = kindOf(kind);
  const supported = matrix.supportedTargets[kind] ?? [];
  const tools = toolsInUse(matrix, device).filter((t) => supported.includes(t));
  const items = itemsOf(matrix, kind, device, tools);
  const q = text.trim().toLowerCase();
  const byName = groupOf(about, (a) => a.name);
  const texts = new Map(about.map((a) => [a.name, a]));
  const found = items.filter((i) => !q || `${i.name} ${texts.get(i.name)?.description ?? ''}`.toLowerCase().includes(q));
  const missing = found.filter((i) => i.missing > 0);
  const rows = state === 'missing' ? missing : found;
  const shown = all ? rows : rows.slice(0, FIRST);
  const now = Date.now();
  const add = async (name: string, on: string, tool: SyncTool) => { setError(''); setError(await onSend(addRequest(matrix, kind, name, on, tool))); };
  const share = async () => { setPanel(null); setError(''); setError(await onSend({ kind: 'sync_all', deviceId: device === 'local' ? null : device })); };
  const grid = { ['--cr-kit-n' as string]: tools.length } as React.CSSProperties;

  return (
    <Plate
      title={plural(items.length, k.one)} data-testid="toolkit-list"
      tools={NEW_PROMPT[kind] && <button type="button" className="cr-link" aria-expanded={panel === 'new'} onClick={() => setPanel(panel === 'new' ? null : 'new')}><Icon name="plus" size={15} />New {k.one}</button>}
    >
      {panel === 'new' && <NewThing kind={kind} onClose={() => setPanel(null)} />}
      <div className="cr-find-filters">
        <div className="cr-find-more">
          <Input type="search" icon="search" placeholder={`Find ${aKind(k.one)}`} aria-label={`Find ${aKind(k.one)}`} value={text} onChange={(e) => setText(e.target.value)} onClear={() => setText('')} />
          {computers.length > 1 && (
            <select className="cr-select" aria-label="Computer" value={device} onChange={(e) => onDevice(e.target.value)}>
              {computers.map((d) => <option key={d} value={d}>{computerName(d)}</option>)}
            </select>
          )}
        </div>
        {items.length > 0 && (
          <div className="cr-kit-bar">
            <SegmentedControl size="sm" label="Show" value={state} onChange={setState} options={[{ value: 'all', label: `All ${found.length}` }, { value: 'missing', label: `Missing in a tool ${missing.length}` }]} />
            {!locked && missing.length > 0 && <Button variant="ghost" aria-expanded={panel === 'share'} onClick={() => setPanel(panel === 'share' ? null : 'share')}>Fill every gap</Button>}
          </div>
        )}
      </div>
      {panel === 'share' && (
        <div className="cr-dec-form" role="group" aria-label="Fill every gap">
          <p>{computerName(device)} gives each skill, server, command, subagent and instruction file to every tool that does not have it. A file that exists stays as it is.</p>
          <div className="cr-cv-actions"><Button variant="primary" onClick={share}>Fill every gap</Button><Button variant="ghost" onClick={() => setPanel(null)}>Cancel</Button></div>
        </div>
      )}
      {error && <p role="alert" className="cr-work-error">{error}</p>}
      {rows.length === 0 ? (
        <p className="cr-cv-quiet">{items.length === 0 ? `No ${k.one} was found on your computers.` : state === 'missing' && !q ? `Every tool on ${computerName(device)} has all of them.` : 'Nothing matches the search.'}</p>
      ) : (
        <div className="cr-kit-table" style={grid}>
          <div className="cr-kit-head" aria-hidden="true"><span />{tools.map((t) => <span key={t}>{toolName(t)}</span>)}</div>
          <ul className="cr-rows">
            {shown.map((i) => {
              const states = tools.map((t) => ({ t, s: cellState(i.cells, intents, kind, i.name, device, t, now) }));
              const on = states.filter((x) => x.s.is === 'here' || x.s.is === 'removing').map((x) => toolName(x.t));
              return (
                <li key={i.name}>
                  <div className="cr-kit-row">
                    <button type="button" className="cr-kit-name" aria-expanded={open === i.name} onClick={() => setOpen(open === i.name ? '' : i.name)}>
                      <b><Icon name={open === i.name ? 'chevronDown' : 'chevronRight'} size={16} />{i.name}</b>
                      <small className="cr-kit-about">{texts.get(i.name)?.description || texts.get(i.name)?.command}</small>
                      <small className="cr-kit-short">{on.length === 0 ? `Not on ${computerName(device)}` : i.missing === 0 ? 'In every tool' : `In ${on.join(', ')}`}</small>
                    </button>
                    {states.map(({ t, s }) => <Cell key={t} s={s} name={i.name} tool={t} locked={locked} onAdd={() => add(i.name, device, t)} />)}
                  </div>
                  {open === i.name && (
                    <Detail item={i} kind={kind} about={byName.get(i.name) ?? []} matrix={matrix} computers={computers} intents={intents} locked={locked} supported={supported} onAdd={add} onRemove={onRemove} />
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {rows.length > FIRST && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${rows.length}`}</button>}
    </Plate>
  );
}

const CELL_WORD: Record<CellState['is'], string> = { here: 'has it', absent: 'does not have it', adding: 'waits for it', removing: 'is being removed', failed: 'did not get it' };

function Cell({ s, name, tool, locked, onAdd }: { s: CellState; name: string; tool: string; locked: boolean; onAdd: () => void }) {
  const label = `${toolName(tool)} ${CELL_WORD[s.is]}`;
  if ((s.is === 'absent' || s.is === 'failed') && !locked) {
    return (
      <button type="button" className="cr-kit-cell" data-is={s.is} title={s.is === 'failed' ? s.why : `Add to ${toolName(tool)}`} aria-label={`${s.is === 'failed' ? `${label}. Try again: add` : 'Add'} ${name} to ${toolName(tool)}`} onClick={onAdd}>
        <span><Icon name={s.is === 'failed' ? 'refresh' : 'plus'} size={16} /></span>
      </button>
    );
  }
  return <span className="cr-kit-cell" data-is={s.is} role="img" aria-label={label} title={label}><span>{s.is !== 'absent' && <Icon name={s.is === 'here' ? 'check' : 'clock'} size={16} />}</span></span>;
}

interface DetailProps extends Pick<SharedProps, 'kind' | 'matrix' | 'computers' | 'about' | 'intents' | 'locked' | 'onRemove'> { item: Item; supported: SyncTool[]; onAdd: (name: string, device: string, tool: SyncTool) => Promise<void> }

function Detail({ item, kind, about, matrix, computers, intents, locked, supported, onAdd, onRemove }: DetailProps) {
  const [asked, setAsked] = useState('');
  const [error, setError] = useState('');
  const now = Date.now();
  const first = about.find((a) => a.description) ?? about[0];
  const paths = new Map(about.map((a) => [`${a.device}:${a.tool}`, a.path]));
  const canHold = new Set(supported);
  const removable = kind !== 'instructions' && !locked;
  const present = computers.flatMap((d) => supported.filter((t) => item.cells[`${d}:${t}`]).map((t) => ({ d, t })));
  const gaps = computers.flatMap((d) => toolsInUse(matrix, d).filter((t) => supported.includes(t) && cellState(item.cells, intents, kind, item.name, d, t, now).is === 'absent').map((t) => ({ d, t })));
  const drop = async (places: Array<{ d: string; t: SyncTool }>) => {
    setAsked('');
    setError('');
    for (const p of places) {
      const e = await onRemove(item.name, p.d, p.t);
      if (e) { setError(`${toolName(p.t)}: ${e}`); return; }
    }
  };
  const addAll = async () => { for (const g of gaps) await onAdd(item.name, g.d, g.t); };
  return (
    <div className="cr-work-body cr-kit-body">
      {first?.description && <p>{first.description}</p>}
      {first?.command && <pre>{first.command}</pre>}
      {!!first?.allowed.length && <p>Runs without a question: {first.allowed.join(', ')}</p>}
      {!locked && (gaps.length > 0 || (removable && present.length > 1)) && (
        <div className="cr-cv-actions">
          {gaps.length > 0 && <Button onClick={addAll}>Add to every tool</Button>}
          {removable && present.length > 1 && <Button variant="ghost" onClick={() => setAsked('all')}>Remove everywhere</Button>}
        </div>
      )}
      {asked === 'all' && <Ask text={`Remove ${item.name} from ${plural(present.length, 'place')}? ${kind === 'mcp' ? 'It is taken out of the config of each tool.' : 'The files are deleted from your computers.'}`} onYes={() => drop(present)} onNo={() => setAsked('')} />}
      {error && <p role="alert" className="cr-work-error">{error}</p>}
      {computers.map((d) => {
        const inUse = new Set(toolsInUse(matrix, d));
        const listed = inUse.size === 0 ? supported : [...inUse].filter((t) => canHold.has(t));
        return (
          <section key={d}>
            {(computers.length > 1 || d !== 'local') && <h3>{computerName(d)}</h3>}
            <ul className="cr-kit-places">
              {listed.map((t) => {
                const s = cellState(item.cells, intents, kind, item.name, d, t, now);
                const id = `${d}:${t}`;
                const path = paths.get(id);
                return (
                  <li key={t}>
                    <ToolBadge tool={t} />
                    <span>
                      {s.is === 'here' ? (path ? <code>{path}</code> : 'Has it') : s.is === 'adding' ? 'Waits for the computer to add it' : s.is === 'removing' ? 'Waits for the computer to remove it' : s.is === 'failed' ? <em>{s.why}</em> : 'Does not have it'}
                    </span>
                    {!locked && (s.is === 'absent' || s.is === 'failed') && <button type="button" className="cr-link" onClick={() => onAdd(item.name, d, t)}>{s.is === 'failed' ? 'Try again' : 'Add'}</button>}
                    {removable && s.is === 'here' && <button type="button" className="cr-link" aria-label={`Remove from ${toolName(t)}`} onClick={() => setAsked(asked === id ? '' : id)}>Remove</button>}
                    {asked === id && <Ask text={`Remove ${item.name} from ${toolName(t)}? ${kind === 'mcp' ? 'It is taken out of the config' : 'The file is deleted'} on ${computerName(d).replace(/^This/, 'this')}.`} onYes={() => drop([{ d, t }])} onNo={() => setAsked('')} />}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function Ask({ text, onYes, onNo }: { text: string; onYes: () => void; onNo: () => void }) {
  return (
    <div className="cr-dec-form cr-kit-ask" role="group" aria-label="Remove">
      <p>{text}</p>
      <div className="cr-cv-actions"><Button variant="danger" onClick={onYes}>Remove</Button><Button variant="ghost" onClick={onNo}>Keep it</Button></div>
    </div>
  );
}

function NewThing({ kind, onClose }: { kind: SyncType; onClose: () => void }) {
  const [what, setWhat] = useState('');
  const k = kindOf(kind);
  const prompt = NEW_PROMPT[kind]?.(what.trim()) ?? '';
  return (
    <div className="cr-dec-form" role="group" aria-label={`New ${k.one}`}>
      <label>{kind === 'mcp' ? 'Which server do you want?' : 'What must it do?'}<textarea className="cr-textarea" rows={2} autoFocus value={what} onChange={(e) => setWhat(e.target.value)} placeholder={kind === 'mcp' ? 'The official Postgres server, read-only' : 'Write release notes from the commits since the last tag'} /></label>
      <p>Your AI makes it on your computer. After the next sync it is in this list, and you can add it to the other tools.</p>
      <div className="cr-cv-actions">{what.trim() && <CopyPrompt text={prompt} />}<Button variant="ghost" onClick={onClose}>Close</Button></div>
      {what.trim() && <PromptText text={prompt} />}
    </div>
  );
}

function OwnList({ kind, rows }: { kind: Kind; rows?: About[] }) {
  const [text, setText] = useState('');
  const [all, setAll] = useState(false);
  const k = kindOf(kind);
  if (!rows) return <p role="status" className="cr-cv-quiet">Loading…</p>;
  const q = text.trim().toLowerCase();
  const found = rows.filter((r) => !q || `${r.name} ${r.description} ${r.tool} ${r.path}`.toLowerCase().includes(q)).sort((a, b) => a.name.localeCompare(b.name));
  return (
    <Plate title={plural(rows.length, k.one)} data-testid="toolkit-list">
      <p className="cr-dec-note">{kind === 'hook' ? 'A hook runs on an event of its own tool, so it stays in that tool.' : 'Each tool has its own plugin format. The skills and servers inside a plugin can go to the other tools.'}</p>
      {rows.length > 8 && <div className="cr-find-filters"><Input type="search" icon="search" placeholder={`Find ${aKind(k.one)}`} aria-label={`Find ${aKind(k.one)}`} value={text} onChange={(e) => setText(e.target.value)} onClear={() => setText('')} /></div>}
      {found.length === 0 ? <p className="cr-cv-quiet">{rows.length === 0 ? `No ${k.one} was found on your computers.` : 'Nothing matches the search.'}</p> : (
        <ul className="cr-rows">
          {(all ? found : found.slice(0, FIRST)).map((r, i) => (
            <li key={`${r.path}-${r.name}-${i}`} className="cr-row cr-kit-own">
              <b>{r.name}</b>
              <ToolBadge tool={r.tool} size="sm" />
              {r.description && <small>{r.description}</small>}
              <code>{r.path}</code>
            </li>
          ))}
        </ul>
      )}
      {found.length > FIRST && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${found.length}`}</button>}
    </Plate>
  );
}

function Computers({ matrix, computers, intents, onSend }: { matrix: ToolkitMatrix; computers: string[]; intents: SyncIntentRow[]; onSend: SharedProps['onSend'] }) {
  const [error, setError] = useState('');
  if (computers.length === 0) return null;
  return (
    <Plate title={computers.length === 1 ? 'Your computer' : 'Your computers'}>
      <ul className="cr-rows">
        {computers.map((d) => {
          const seen = matrix.deviceMeta?.[d]?.lastSeenAt ?? null;
          const off = seen === null || Date.now() - seen > DEVICE_OFFLINE_MS;
          const left = missingOn(matrix, d);
          const busy = intents.some((i) => i.kind === 'pull' && !i.name && i.device_id === d && i.status === 'pending');
          return (
            <li key={d} className="cr-row cr-kit-computer">
              <b>{computerName(d)}</b>
              <small>{seen ? `Seen ${since(seen)}` : ''}</small>
              <small>{[toolsInUse(matrix, d).map(toolName).join(', ') || 'No AI tool yet', left > 0 && `${left} of your account are not on it`].filter(Boolean).join('. ')}</small>
              {off && d !== 'local' && <small className="cr-kit-off">Changes wait until it syncs again.</small>}
              {left > 0 && computers.length > 1 && <Button size="sm" disabled={busy} onClick={async () => setError(await onSend({ kind: 'pull', deviceId: d === 'local' ? null : d }))}>{busy ? 'Waits for the computer' : `Install the missing ${left}`}</Button>}
            </li>
          );
        })}
      </ul>
      {error && <p role="alert" className="cr-work-error">{error}</p>}
    </Plate>
  );
}

const STATE = { waiting: { label: 'Waiting', kind: 'info' }, done: { label: 'Done', kind: 'ok' }, failed: { label: 'Failed', kind: 'err' } } as const;

function Changes({ rows }: { rows: SyncIntentRow[] }) {
  const [all, setAll] = useState(false);
  const known = rows.filter((r) => ['copy', 'remove', 'pull', 'sync_all'].includes(r.kind));
  if (known.length === 0) return null;
  return (
    <Plate title="Changes" data-testid="toolkit-changes">
      <ul className="cr-rows">
        {(all ? known : known.slice(0, 6)).map((r) => {
          const c = describeChange(r);
          return (
            <li key={r.id} className="cr-row cr-kit-change">
              <b>{c.title}</b>
              <Chip size="sm" kind={STATE[c.state].kind}>{STATE[c.state].label}</Chip>
              <small>{c.note}</small>
              <small>{since(c.at)}</small>
            </li>
          );
        })}
      </ul>
      {known.length > 6 && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${known.length}`}</button>}
    </Plate>
  );
}
