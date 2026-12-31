// The command that connects a computer, and the wait for its first conversations.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createTeam, getMe, getSyncStatus, mintDeviceToken, type SyncLimitPayload, type SyncStatus } from '../services/api';
import { isCloud } from '../services/auth';
import { formatMB } from '../utils/bytes';
import { Button, Input } from './primitives';
import { CopyPrompt, plural } from './WorkParts';

const HOSTED = 'https://chatrecall.dev';

/** The address that the CLI talks to. A build with VITE_API_BASE serves the API elsewhere. */
export function serverOrigin(): string {
  const base = (import.meta.env.VITE_API_BASE as string | undefined) || '';
  return base ? base.replace(/\/api\/?$/, '') : window.location.origin;
}
const connectCommand = () => (serverOrigin() === HOSTED ? 'npx chat-recall init' : `npx chat-recall init --server ${serverOrigin()}`);

export function Command({ text }: { text: string }) {
  return <div className="cr-set-cmd"><code>{text}</code><CopyPrompt text={text} label="Copy" variant="secondary" /></div>;
}

/** The workspace of this person. A new person gets one. */
export async function ownTeam(): Promise<string> {
  const me = await getMe();
  if (me.teams.length > 0) return me.teams[0].team_slug;
  return (await createTeam(me.user.email?.split('@')[0]?.replace(/[^a-z0-9]/gi, '') || 'workspace')).slug;
}

export default function ConnectMachine({ onFirstData }: { onFirstData?: (sessions: number) => void }) {
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [limit, setLimit] = useState<SyncLimitPayload | null>(null);
  const first = useRef<number | null>(null);
  const told = useRef(false);
  useEffect(() => {
    const onLimit = (e: Event) => setLimit((e as CustomEvent<SyncLimitPayload>).detail ?? null);
    window.addEventListener('cr:sync-limit', onLimit);
    return () => window.removeEventListener('cr:sync-limit', onLimit);
  }, []);
  useEffect(() => {
    let on = true;
    const read = () => getSyncStatus().then((s) => {
      if (!on) return;
      first.current ??= s.sessions;
      setStatus(s);
      if (onFirstData && s.sessions > 0 && !told.current) { told.current = true; onFirstData(s.sessions); }
    }).catch(() => { /* the next read asks again */ });
    void read();
    const timer = window.setInterval(read, 5000);
    return () => { on = false; window.clearInterval(timer); };
  }, [onFirstData]);
  const arrived = status && first.current !== null ? status.sessions - first.current : 0;
  return (
    <div className="cr-connect">
      <ol className="cr-steps">
        <li><b>Run this on the computer</b><Command text={connectCommand()} /></li>
        <li><b>Approve it in the browser</b><p>The command opens a page here. Check that the code is the same, then approve.</p></li>
        <li><b>Your conversations arrive</b>
          <p role="status">{arrived > 0 ? `${plural(arrived, 'new conversation')} arrived.` : status?.progress ? `${status.progress.done.toLocaleString()} of ${status.progress.total.toLocaleString()} files read.` : 'Waiting for the first ones.'}</p>
        </li>
      </ol>
      <p className="cr-dec-note">It needs Node.js 22 or later. It finds your AI tools, and masks passwords and keys before it sends anything.</p>
      {limit && (
        <div className="cr-set-warn" data-testid="sync-limit-notice">
          <p>{limit.kind === 'sync_quota'
            ? `You synced ${formatMB(limit.used)} of ${formatMB(limit.limit)} this month. The sync starts again ${limit.resetsAt ? `on ${new Date(limit.resetsAt).toLocaleDateString()}` : 'next month'}.`
            : `You store ${formatMB(limit.used)} of ${formatMB(limit.limit)}. The sync is paused, and your data stays.`}</p>
          <Button variant="primary" onClick={() => window.location.assign(limit.upgradeUrl || '/?view=account&show=plans')}>See plans</Button>
        </div>
      )}
      {isCloud() && <TokenForm />}
    </div>
  );
}

/** For a computer where nobody can open a browser, such as a build server. */
function TokenForm() {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [made, setMade] = useState<{ id: string; token: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const make = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const r = await mintDeviceToken(await ownTeam(), name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-'));
      setMade({ id: r.device_id, token: r.token });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The token was not made.');
    } finally {
      setBusy(false);
    }
  };
  if (made) {
    return (
      <div className="cr-connect-token">
        <p><b>The token of {made.id}.</b> We show it only now. Run this line on that computer, then <code>npx chat-recall sync</code>.</p>
        <Command text={`npx chat-recall login ${serverOrigin()} --token ${made.token}`} />
      </div>
    );
  }
  return (
    <div className="cr-connect-token">
      <button type="button" className="cr-link" aria-expanded={open} onClick={() => setOpen(!open)}>No browser on that computer?</button>
      {open && (
        <form className="cr-acc-form" onSubmit={(e) => void make(e)}>
          <label htmlFor="token-name">Name of the computer</label>
          <div className="cr-acc-line"><Input id="token-name" placeholder="build-server" value={name} onChange={(e) => setName(e.target.value)} /><Button type="submit" disabled={busy || !name.trim()}>{busy ? 'Making…' : 'Make a token'}</Button></div>
        </form>
      )}
      {error && <p role="alert" className="cr-work-error">{error}</p>}
    </div>
  );
}
