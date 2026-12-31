// /?view=connect&device=…: the installer opens this page and waits for the token in the terminal.
import { useEffect, useRef, useState } from 'react';
import { getSyncStatus, mintDeviceToken } from '../services/api';
import { Command, ownTeam } from './ConnectMachine';
import Hallway from './Hallway';
import { Button } from './primitives';
import { plural } from './WorkParts';

function deviceFromUrl(): string {
  const d = new URLSearchParams(window.location.search).get('device') || '';
  return d.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'my-computer';
}

export default function ConnectTokenPage() {
  const [token, setToken] = useState('');
  const [device, setDevice] = useState('');
  const [error, setError] = useState('');
  const [arrived, setArrived] = useState(0);
  const ran = useRef(false);

  const mint = async () => {
    setError('');
    try {
      const r = await mintDeviceToken(await ownTeam(), deviceFromUrl());
      setDevice(r.device_id);
      setToken(r.token);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The server did not answer.');
    }
  };
  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    void mint();
  }, []);

  useEffect(() => {
    if (!token) return;
    let first: number | null = null;
    const t = window.setInterval(() => {
      void getSyncStatus().then((s) => {
        if (first === null) first = s.sessions;
        else if (s.sessions > first) { setArrived(s.sessions); window.clearInterval(t); }
      }).catch(() => { /* the next check asks again */ });
    }, 5000);
    return () => window.clearInterval(t);
  }, [token]);

  const home = <a className="cr-btn" data-variant={arrived ? 'primary' : undefined} data-size="lg" href="/">Open Home</a>;
  if (error) {
    return (
      <Hallway title="Your computer is not connected" data-testid="connect-error">
        <p role="alert" className="cr-work-error">{error}</p>
        <Button variant="primary" size="lg" onClick={() => void mint()}>Try again</Button>
        <p className="cr-dec-note">If your server has no sign-in, run this in the terminal:</p>
        <Command text={`chat-recall login ${window.location.origin}`} />
      </Hallway>
    );
  }
  if (!token) return <Hallway title="One moment…" lead="We make a token for this computer." />;
  if (arrived) return <Hallway title="Your computer is connected" lead={`${plural(arrived, 'conversation')} arrived.`} data-testid="connect-done">{home}</Hallway>;
  return (
    <Hallway title="Paste this token in your terminal" lead={<>It connects <b>{device}</b>. You see it only once.</>} data-testid="connect-token">
      <Command text={token} />
      <p className="cr-dec-note" role="status">Waiting for the first conversation…</p>
      {home}
    </Hallway>
  );
}
