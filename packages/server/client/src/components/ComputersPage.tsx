// The computers that send conversations: is each one working, and what to do if not.
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  getCollectorEvents, getFleetHealth, getMe, getSecurityConfig, getSyncStatus, listDevices, revokeDevice, setCollectTelemetry,
  type CollectorEvent, type SyncStatus,
} from '../services/api';
import { useUrlState } from '../services/url-state';
import { computersOf, duration, eventDetail, eventLabel, isFailure, type Computer } from '../utils/computer-words';
import ConnectMachine from './ConnectMachine';
import { Button, Chip, Page, Plate, Tabs } from './primitives';
import { plural, since } from './WorkParts';

const VIEWS = [{ value: 'computers', label: 'Computers' }, { value: 'log', label: 'Reports' }];
const sentence = (s: string) => `${s.replace(/^./, (c) => c.toUpperCase())}.`;
const ago = (at: number | null | undefined) => (at ? since(at) : 'Never');

export default function ComputersPage({ onOpenSettings }: { onOpenSettings: () => void }) {
  const [show, setShow] = useUrlState('show', 'computers', { valid: (v) => VIEWS.some((o) => o.value === v), clearOnUnmount: true });
  const [list, setList] = useState<Computer[] | null>(null);
  const [team, setTeam] = useState<string | null>(null);
  const [sync, setSync] = useState<SyncStatus | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setError('');
    try {
      const health = await getFleetHealth();
      const slug = await getMe().then((me) => me.teams[0]?.team_slug ?? null).catch(() => null);
      const tokens = slug ? await listDevices(slug).catch(() => []) : [];
      setTeam(slug);
      setList(computersOf(health.devices, tokens));
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'The computers did not load.');
    }
  }, []);
  useEffect(() => {
    void load();
    getSyncStatus().then(setSync).catch(() => { /* the cards show the last contact */ });
  }, [load]);
  const bad = list?.filter((d) => d.warnings.length > 0).length ?? 0;
  const lead = !list || list.length === 0 ? undefined : bad === 0 ? `${list.length === 1 ? 'It works' : `All ${list.length} work`}.` : `${bad} of ${list.length} ${bad === 1 ? 'has' : 'have'} a problem.`;
  return (
    <Page title="Computers" lead={lead} data-testid="computers-page">
      <Tabs label="Computers" options={VIEWS} value={show} onChange={setShow} />
      {show === 'log' ? <Reports /> : (
        <div className="cr-cols">
          <div>
            {error && <p role="alert" className="cr-work-error">{error} <button type="button" className="cr-link" onClick={() => void load()}>Try again</button></p>}
            {!list && !error && <p role="status" className="cr-cv-quiet">Loading…</p>}
            {sync?.progress && (
              <Plate title="Sync in progress"><div className="cr-comp-progress"><span role="status">{sync.progress.done.toLocaleString()} of {sync.progress.total.toLocaleString()} files read</span><u><i style={{ width: `${Math.min(100, (sync.progress.done / Math.max(1, sync.progress.total)) * 100)}%` }} /></u></div></Plate>
            )}
            {list?.length === 0 && <Plate title="No computer yet"><p className="cr-dec-note">Connect the computer where you use your AI tools.</p></Plate>}
            {list?.map((d) => <ComputerCard key={d.deviceId} computer={d} team={team} onGone={() => void load()} onOpenSettings={onOpenSettings} />)}
          </div>
          <div>
            <Plate title={list?.length ? 'Connect another computer' : 'Connect a computer'} data-testid="connect-computer"><ConnectMachine /></Plate>
            {!!list?.length && <Reporting />}
          </div>
        </div>
      )}
    </Page>
  );
}

function ComputerCard({ computer: d, team, onGone, onOpenSettings }: { computer: Computer; team: string | null; onGone: () => void; onOpenSettings: () => void }) {
  const [ask, setAsk] = useState(false);
  const [error, setError] = useState('');
  const disconnect = async () => {
    try { await revokeDevice(team!, d.deviceId); onGone(); } catch (e) { setError(e instanceof Error ? e.message : 'The computer is still connected.'); }
  };
  const facts: Array<[string, string]> = [
    ['Last contact', ago(d.lastSeenAt)],
    ['Last conversation received', ago(d.lastSyncAt)],
    ['Conversations', d.sessions.toLocaleString()],
    ['Version', d.cliVersion ?? 'Not reported'],
    ['System', d.os ?? 'Not reported'],
  ];
  // A sync with nothing new to check reports 0.
  if (d.telemetry?.lastScanMs) facts.push(['Time to check for secrets', duration(d.telemetry.lastScanMs)]);
  if (d.telemetry?.rssPeakMb != null) facts.push(['Most memory used', `${d.telemetry.rssPeakMb} MB`]);
  return (
    <Plate title={d.deviceId} tools={<Chip size="sm" kind={d.warnings.length ? 'warn' : 'ok'}>{d.warnings.length ? 'Problem' : 'Working'}</Chip>} data-testid="computer">
      {d.warnings.length > 0 && <ul className="cr-comp-bad">{d.warnings.map((w) => <li key={w}>{sentence(w)}</li>)}</ul>}
      <dl className="cr-comp-facts">{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
      {!!d.notes?.length && <ul className="cr-comp-notes" aria-label="Good to know">{d.notes.map((n) => <li key={n}>{sentence(n)}</li>)}</ul>}
      <div className="cr-cv-actions">
        {d.folders.pending > 0 && <Button size="sm" variant="primary" onClick={onOpenSettings}>Choose the folders</Button>}
        {team && !ask && <Button size="sm" onClick={() => setAsk(true)}>Disconnect</Button>}
      </div>
      {ask && (
        <div className="cr-set-warn" role="alert">
          <p>{d.deviceId} then sends nothing until you connect it again. Its conversations stay here.</p>
          <div className="cr-cv-actions"><Button variant="danger" onClick={() => void disconnect()}>Yes, disconnect it</Button><Button onClick={() => setAsk(false)}>Cancel</Button></div>
        </div>
      )}
      {error && <p role="alert" className="cr-work-error">{error}</p>}
    </Plate>
  );
}

function Reporting() {
  const [config, setConfig] = useState<{ on: boolean; verify: boolean } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { getSecurityConfig().then((c) => setConfig({ on: c.telemetry, verify: c.verifySecrets })).catch(() => { /* no permission: no switch */ }); }, []);
  if (!config) return null;
  const change = (on: boolean) => {
    setConfig({ ...config, on });
    setError('');
    setCollectTelemetry(on, config.verify).catch((e) => { setConfig({ ...config, on: !on }); setError(e instanceof Error ? e.message : 'The change was not saved.'); });
  };
  return (
    <Plate title="Health reports" data-testid="health-reports">
      <label className="cr-switch cr-set-switch">
        <span>Let the computers report problems<small>They send times, counts, errors, the version and the memory used. They never send conversations, file paths or project names in a report.</small></span>
        <input type="checkbox" role="switch" checked={config.on} onChange={(e) => change(e.target.checked)} /><i aria-hidden="true" />
      </label>
      {error && <p role="alert" className="cr-work-error">{error}</p>}
    </Plate>
  );
}

function Reports() {
  const [events, setEvents] = useState<CollectorEvent[] | null>(null);
  const [error, setError] = useState('');
  const [from, setFrom] = useUrlState('from', '', { clearOnUnmount: true });
  const [only, setOnly] = useUrlState('only', '', { valid: (v) => v === 'problems', clearOnUnmount: true });
  const [limit, setLimit] = useState(40);
  useEffect(() => { getCollectorEvents({ limit: 200 }).then((r) => setEvents(r.events)).catch((e) => setError(e instanceof Error ? e.message : 'The reports did not load.')); }, []);
  const names = useMemo(() => [...new Set((events ?? []).map((e) => e.device_id).filter(Boolean))].sort(), [events]);
  const shown = (events ?? []).filter((e) => (!from || e.device_id === from) && (only !== 'problems' || isFailure(e)));
  if (error) return <p role="alert" className="cr-work-error">{error}</p>;
  if (!events) return <p role="status" className="cr-cv-quiet">Loading…</p>;
  if (events.length === 0) return <Plate title="No reports"><p className="cr-dec-note">A computer reports after its next sync, if health reports are on.</p></Plate>;
  return (
    <Plate data-testid="computer-reports">
      <div className="cr-comp-filter">
        <label className="cr-switch"><input type="checkbox" role="switch" checked={only === 'problems'} onChange={(e) => setOnly(e.target.checked ? 'problems' : '')} /><i aria-hidden="true" /><span>Only problems</span></label>
        {names.length > 1 && <select className="cr-select" aria-label="Computer" value={from} onChange={(e) => setFrom(e.target.value)}><option value="">Every computer</option>{names.map((n) => <option key={n}>{n}</option>)}</select>}
      </div>
      {shown.length === 0 ? <p className="cr-cv-quiet">No report fits.</p> : (
        <ul className="cr-rows">
          {shown.slice(0, limit).map((e, i) => (
            <li key={`${e.ts}-${i}`} className="cr-row cr-set-row">
              <b>{eventLabel(e.kind)}{isFailure(e) && <> <Chip size="sm" kind="warn">Problem</Chip></>}</b><span title={new Date(e.ts).toLocaleString()}>{since(e.ts)}</span>
              <small>{[e.device_id, e.cli_version && `version ${e.cli_version}`, eventDetail(e)].filter(Boolean).join(', ')}</small>
            </li>
          ))}
        </ul>
      )}
      {shown.length > limit && <button type="button" className="cr-more" onClick={() => setLimit(limit + 40)}>Show {Math.min(40, shown.length - limit)} more of {plural(shown.length, 'report')}</button>}
    </Plate>
  );
}
