/**
 * /?view=connect — the installer's landing spot. The terminal flow is:
 *
 *   curl …/install.sh | sh   →   opens this page   →   user pastes the token back
 *
 * So this page has ONE job: get the signed-in user a device token with zero
 * clicks. It resolves (or auto-creates) the workspace, mints a token for the
 * device name passed in ?device=, and shows it full-size with a Copy button.
 * No navigation, no forms — the user is mid-command in a terminal.
 */
import React, { useEffect, useRef, useState } from 'react';
import { useDocumentScroll } from '../hooks/useDocumentScroll';
import { Button } from './primitives';
import { getMe, createTeam, mintDeviceToken, getSyncStatus } from '../services/api';

function deviceFromUrl(): string {
  try {
    const d = new URLSearchParams(window.location.search).get('device') || '';
    const clean = d.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    return clean || 'my-machine';
  } catch {
    return 'my-machine';
  }
}

export default function ConnectTokenPage() {
  useDocumentScroll();
  const [state, setState] = useState<'working' | 'done' | 'error'>('working');
  const [token, setToken] = useState('');
  const [deviceId, setDeviceId] = useState('');
  const [err, setErr] = useState('');
  const [copied, setCopied] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [synced, setSynced] = useState(0);
  const tokenRef = useRef<HTMLPreElement | null>(null);
  const ranRef = useRef(false);

  const mint = async () => {
    setState('working');
    setErr('');
    try {
      const me = await getMe();
      const slug = me.teams.length > 0
        ? me.teams[0].team_slug
        : (await createTeam(me.user.email?.split('@')[0]?.replace(/[^a-z0-9]/gi, '') || 'workspace')).slug;
      const r = await mintDeviceToken(slug, deviceFromUrl());
      setToken(r.token);
      setDeviceId(r.device_id);
      setState('done');
      setStatusMsg('Device token ready to copy.');
    } catch (e: any) {
      setErr(String(e?.message || e));
      setState('error');
      setStatusMsg('Could not connect this machine.');
    }
  };

  useEffect(() => {
    if (ranRef.current) return;
    ranRef.current = true;
    void mint();
  }, []);

  useEffect(() => {
    if (state !== 'done') return;
    let cancelled = false;
    let baseline: number | null = null;
    const t = setInterval(async () => {
      try {
        const s = await getSyncStatus();
        if (cancelled) return;
        if (baseline === null) { baseline = s.sessions; return; }
        if (s.sessions > baseline) {
          setSynced(s.sessions);
          setStatusMsg(`Connected — ${s.sessions} sessions synced.`);
          clearInterval(t);
        }
      } catch { /* keep polling */ }
    }, 5000);
    return () => { cancelled = true; clearInterval(t); };
  }, [state]);

  const copyToken = async () => {
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
      setStatusMsg('Copied token to clipboard');
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      if (tokenRef.current) {
        try {
          const range = document.createRange();
          range.selectNodeContents(tokenRef.current);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        } catch { /* selectable via CSS */ }
      }
      setStatusMsg('Could not copy automatically. Text selected — press Ctrl+C or Cmd+C.');
    }
  };

  return (
    <div style={{
      minHeight: '100dvh', display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: 'var(--cr-ink-0)', color: 'var(--cr-fg-1)', padding: 'clamp(16px, 5vw, 24px)',
    }}>
      <div style={{ maxWidth: 640, width: '100%' }}>
        <div className="cr-sr-only" role="status" aria-live="polite">{statusMsg}</div>
        <div style={{ fontSize: 22, fontWeight: 700, marginBottom: 8 }}>
          {state === 'done'
            ? (synced > 0 ? `Connected — ${synced} session${synced === 1 ? '' : 's'} synced` : 'Paste this token in your terminal')
            : state === 'error'
              ? 'Could not connect this machine'
              : 'Connecting your machine…'}
        </div>

        {state === 'working' && (
          <div style={{ color: 'var(--cr-fg-2)', fontSize: 14 }}>Setting up your workspace and creating a one-time device token.</div>
        )}

        {state === 'error' && (
          <div style={{ fontSize: 14, lineHeight: 1.6 }}>
            <div style={{ color: 'var(--cr-err-500)', marginBottom: 10 }}>{err}</div>
            <div style={{ color: 'var(--cr-fg-2)', marginBottom: 14 }}>
              If this is a self-hosted server without sign-in, run{' '}
              <code>chat-recall login {window.location.origin}</code> in your terminal instead.
            </div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <Button variant="primary" onClick={() => void mint()}>Retry</Button>
              <Button variant="secondary" onClick={() => window.location.replace('/')}>Open Home</Button>
            </div>
          </div>
        )}

        {state === 'done' && (
          <>
            <div style={{ color: 'var(--cr-fg-2)', fontSize: 14, marginBottom: 16 }}>
              For <strong style={{ color: 'var(--cr-fg-1)' }}>{deviceId}</strong>. Shown once.
              Copy it and paste it back into your terminal — sync starts automatically.
            </div>
            <div style={{ display: 'flex', alignItems: 'stretch', gap: 10 }}>
              <pre ref={tokenRef} style={{
                flex: 1, margin: 0, padding: '16px 18px', borderRadius: 0,
                border: '1px solid var(--cr-line-2)', background: 'var(--cr-ink-1)',
                fontSize: 16, lineHeight: 1.5, overflowX: 'auto', whiteSpace: 'pre',
                WebkitOverflowScrolling: 'touch', overscrollBehaviorX: 'contain',
                userSelect: 'all',
              }}>{token}</pre>
              <Button
                variant="primary"
                onClick={() => void copyToken()}
                aria-label="Copy token to clipboard"
              >{copied ? 'Copied' : 'Copy'}</Button>
            </div>
            <div style={{
              marginTop: 18, padding: '10px 12px', borderRadius: 0, fontSize: 13,
              border: '1px solid var(--cr-line-1)',
              background: synced > 0 ? 'var(--cr-ok-surf)' : 'var(--cr-ink-1)',
              color: synced > 0 ? 'var(--cr-ok-500)' : 'var(--cr-fg-2)',
            }}>
              {synced > 0
                ? <>Your machine is syncing in the background.</>
                : <>Waiting for the first session to arrive. Paste the token in your terminal to start syncing.</>}
            </div>
            <div style={{ marginTop: 12 }}>
              <Button variant="secondary" onClick={() => window.location.replace('/')}>Open Home →</Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
