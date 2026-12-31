// /consent?client_id=…&sig=…: the person lets an assistant use the account.
// The page sends the signed query back unchanged. The server checks the signature.
import { useEffect, useState } from 'react';
import { consentDecision, oauthClientName } from '../services/auth';
import Hallway from './Hallway';
import { Button } from './primitives';

export default function ConsentPage() {
  const query = window.location.search.replace(/^\?/, '');
  const params = new URLSearchParams(query);
  const clientId = params.get('client_id') || '';
  const pending = !!clientId && params.has('sig');
  const [name, setName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (pending) void oauthClientName(clientId).then(setName);
  }, [clientId, pending]);

  const decide = async (accept: boolean) => {
    setBusy(true);
    setError('');
    const r = await consentDecision(query, accept);
    if (r.ok) return window.location.replace(r.redirect);
    setBusy(false);
    setError(r.error);
  };

  if (!pending) {
    return (
      <Hallway title="Nothing to approve" lead="This page opens when Claude, ChatGPT or another assistant asks to connect. Start the connection again from the assistant." data-testid="consent-none">
        <a className="cr-btn" data-size="lg" href="/app">Open Home</a>
      </Hallway>
    );
  }
  return (
    <Hallway title={`Connect ${name || 'an assistant'}?`} data-testid="consent-ask">
      <p>{name || 'The assistant'} will be able to:</p>
      <ul className="cr-hall-list">
        <li>search and read your conversations</li>
        <li>save notes, facts and tasks</li>
      </ul>
      <p>This lasts until you disconnect it.</p>
      {!name && <p className="cr-work-error">The assistant did not give a name. Its id is <code>{clientId}</code></p>}
      {error && <p role="alert" className="cr-work-error">{error}</p>}
      <div className="cr-hall-two">
        <Button variant="primary" size="lg" disabled={busy} onClick={() => void decide(true)}>{busy ? 'Wait…' : 'Allow'}</Button>
        <Button size="lg" disabled={busy} onClick={() => void decide(false)}>Deny</Button>
      </div>
      <p className="cr-dec-note">If you did not start this, choose Deny.</p>
    </Hallway>
  );
}
