// The operator's view: how much each workspace of this server holds.
import { useEffect, useState, type FormEvent } from 'react';
import { getAdminMetrics, type AdminMetricsResponse } from '../services/api';
import { isCloud } from '../services/auth';
import { Button, Input, Page, Plate } from './primitives';
import { plural } from './WorkParts';

const KEY = 'cr-admin-key';
const SORTS = { sessions: 'Most conversations', raw: 'Most transcripts', verified: 'Most working secrets', tenant: 'Name' } as const;
type Sort = keyof typeof SORTS;
const PAGE = 50;

export default function AdminPage({ onClose }: { onClose?: () => void }) {
  const [data, setData] = useState<AdminMetricsResponse | null>(null);
  const [refused, setRefused] = useState(false);
  const [error, setError] = useState('');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(true);
  const [find, setFind] = useState('');
  const [sort, setSort] = useState<Sort>('sessions');
  const [show, setShow] = useState(PAGE);

  const load = async () => {
    setBusy(true);
    setError('');
    try {
      setData(await getAdminMetrics());
      setRefused(false);
    } catch (e) {
      const text = e instanceof Error ? e.message : '';
      setRefused(/40[13]|operator role|key/i.test(text));
      setError(text || 'The server did not answer.');
      setData(null);
    }
    setBusy(false);
  };
  useEffect(() => { void load(); }, []);

  const signIn = (e: FormEvent) => {
    e.preventDefault();
    localStorage.setItem(KEY, key.trim());
    setKey('');
    void load();
  };
  const forget = () => {
    localStorage.removeItem(KEY);
    setData(null);
    setRefused(true);
    setError('');
  };

  if (!data) {
    return (
      <Page title="Admin" narrow data-testid="admin-page">
        {busy ? <p className="cr-dec-note" role="status">Loading…</p> : refused && isCloud() ? (
          <Plate title="This account is not an operator" data-testid="admin-refused">
            <p className="cr-dec-note">Only the operator of this server can open this page.</p>
            {onClose && <Button onClick={onClose}>Back to Home</Button>}
          </Plate>
        ) : refused ? (
          <Plate title="Admin key" data-testid="admin-key">
            <form className="cr-acc-form" onSubmit={signIn}>
              <label htmlFor="admin-key">The value of <code>ADMIN_KEY</code> on your server</label>
              <Input id="admin-key" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} />
              {error && localStorage.getItem(KEY) && <p role="alert" className="cr-work-error">The server did not accept this key.</p>}
              <div className="cr-cv-actions"><Button type="submit" variant="primary" disabled={!key.trim()}>Open</Button></div>
            </form>
          </Plate>
        ) : (
          <Plate title="Admin could not load">
            <p role="alert" className="cr-work-error">{error}</p>
            <Button variant="primary" onClick={() => void load()}>Try again</Button>
          </Plate>
        )}
      </Page>
    );
  }

  const needle = find.trim().toLowerCase();
  const rows = data.tenants
    .filter((t) => t.tenant.toLowerCase().includes(needle))
    .sort((a, b) => (sort === 'tenant' ? 0 : b[sort] - a[sort]) || a.tenant.localeCompare(b.tenant));
  const most = Math.max(1, ...data.tenants.map((t) => t.sessions));
  const n = (v: number) => v.toLocaleString();
  const { totals } = data;

  return (
    <Page
      title="Admin"
      lead={`${plural(totals.tenants, 'workspace')} on this server.`}
      tools={<>
        <Button icon="refresh" disabled={busy} onClick={() => void load()}>{busy ? 'Loading…' : 'Refresh'}</Button>
        {!isCloud() && localStorage.getItem(KEY) && <Button variant="ghost" onClick={forget}>Forget the key</Button>}
      </>}
      data-testid="admin-page"
    >
      <Plate title="All workspaces">
        <dl className="cr-comp-facts">
          <div><dt>Conversations</dt><dd>{n(totals.sessions)}</dd></div>
          <div><dt>Transcripts stored</dt><dd>{n(totals.raw)}</dd></div>
          <div><dt>Search entries</dt><dd>{n(totals.chunks)}</dd></div>
          <div><dt>Possible secrets</dt><dd>{n(totals.findings)}</dd></div>
          <div><dt>Secrets that work</dt><dd>{n(totals.verified)}</dd></div>
        </dl>
      </Plate>
      <Plate title="Workspaces" data-testid="admin-workspaces">
        <div className="cr-admin-tools">
          <Input icon="search" placeholder="Find a workspace" aria-label="Find a workspace" value={find} onChange={(e) => { setFind(e.target.value); setShow(PAGE); }} onClear={() => setFind('')} />
          <select className="cr-select" aria-label="Order" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
            {Object.entries(SORTS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </div>
        {rows.length === 0 ? <p className="cr-dec-note">{needle ? 'No workspace has this name.' : 'No workspace yet.'}</p> : (
          <ul className="cr-admin-rows">
            {rows.slice(0, show).map((t) => (
              <li key={t.tenant}>
                <b>{t.tenant}</b>
                <em>{plural(t.sessions, 'conversation')}</em>
                <u aria-hidden="true"><i style={{ width: `${(t.sessions / most) * 100}%` }} /></u>
                <small>
                  {plural(t.raw, 'transcript')}, {n(t.chunks)} search entries, {plural(t.findings, 'possible secret')}
                  {t.verified > 0 && <>, <strong>{plural(t.verified, 'secret')} that {t.verified === 1 ? 'works' : 'work'}</strong></>}
                </small>
              </li>
            ))}
          </ul>
        )}
        {rows.length > show && <button type="button" className="cr-more" onClick={() => setShow(show + PAGE)}>Show {Math.min(PAGE, rows.length - show)} more</button>}
      </Plate>
    </Page>
  );
}
