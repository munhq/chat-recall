// /device?user_code=…: the person confirms that a program can use the account (RFC 8628).
import { useEffect, useState } from 'react';
import { deviceDecision, deviceFunnelHeaders } from '../services/auth';
import Hallway from './Hallway';
import { Button } from './primitives';

const HOME = '/app';

export default function DeviceApprovePage() {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('user_code') || '';
  // The MCP server names itself in the link. A plain login does not.
  const editor = params.get('via') === 'mcp';
  const [state, setState] = useState<'ask' | 'busy' | 'approved' | 'denied'>('ask');
  const [error, setError] = useState('');

  useEffect(() => {
    if (state !== 'approved') return;
    const t = window.setTimeout(() => window.location.assign(HOME), 4000);
    return () => window.clearTimeout(t);
  }, [state]);

  const decide = async (approve: boolean) => {
    setState('busy');
    setError('');
    let storage: Storage | null = null;
    try { storage = window.localStorage; } catch { storage = null; }
    const r = await deviceDecision(code, approve, deviceFunnelHeaders(window.location.search, storage));
    setState(!r.ok ? 'ask' : approve ? 'approved' : 'denied');
    if (!r.ok) setError(r.error);
  };

  if (!code) {
    return (
      <Hallway title="The code is missing" lead="Open the full link that your terminal or editor shows." data-testid="device-missing">
        <a className="cr-btn" data-size="lg" href={HOME}>Open Home</a>
      </Hallway>
    );
  }
  if (state === 'approved') {
    return (
      <Hallway title="Your computer is connected" lead="Your conversations start to arrive now. Home opens in a moment and shows the progress." data-testid="device-approved">
        <a className="cr-btn" data-variant="primary" data-size="lg" href={HOME}>Open Home</a>
        <p className="cr-dec-note">{editor ? 'Your editor' : 'The terminal'} does the rest of the setup.</p>
      </Hallway>
    );
  }
  if (state === 'denied') return <Hallway title="Nothing was connected" lead="You can close this tab." data-testid="device-denied" />;
  return (
    <Hallway title="Connect this computer?" lead={`Check that ${editor ? 'your editor' : 'your terminal'} shows the same code.`} data-testid="device-ask">
      <p className="cr-hall-code" aria-label={`Code ${code.split('').join(' ')}`}>{code}</p>
      {error && <p role="alert" className="cr-work-error">{error}</p>}
      <div className="cr-hall-two">
        <Button variant="primary" size="lg" disabled={state === 'busy'} onClick={() => void decide(true)}>{state === 'busy' ? 'Wait…' : 'Approve'}</Button>
        <Button size="lg" disabled={state === 'busy'} onClick={() => void decide(false)}>Deny</Button>
      </div>
      <p className="cr-dec-note">If the codes are different, or you did not start this, choose Deny.</p>
    </Hallway>
  );
}
