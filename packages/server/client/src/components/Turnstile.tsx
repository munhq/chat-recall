/**
 * The Cloudflare Turnstile check of the auth forms.
 *
 * The server asks for a token on every route that sends a mail and on the
 * password sign-in, when both Turnstile keys are set (util/turnstile.ts). It
 * names the public site key on /api/capabilities; with no key there is no widget
 * and no script. This component is local, so the client needs no other private
 * package than the one it has.
 */
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { turnstileSiteKey } from '../services/auth';

interface TurnstileApi {
  render(el: HTMLElement, options: Record<string, unknown>): string;
  reset(id: string): void;
  remove(id: string): void;
}

const SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
let loading: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  const w = window as unknown as { turnstile?: TurnstileApi };
  if (w.turnstile) return Promise.resolve(w.turnstile);
  loading ??= new Promise<TurnstileApi>((resolve, reject) => {
    const fail = () => { loading = null; reject(new Error('the Turnstile script did not load')); };
    const s = document.createElement('script');
    s.src = SCRIPT;
    s.async = true;
    s.onload = () => (w.turnstile ? resolve(w.turnstile) : fail());
    s.onerror = fail;
    document.head.appendChild(s);
  });
  return loading;
}

function Widget({ siteKey, resetKey, onToken, onFail }: {
  siteKey: string;
  resetKey: number;
  onToken: (token: string | null) => void;
  onFail: () => void;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const widget = useRef<{ api: TurnstileApi; id: string } | null>(null);

  useEffect(() => {
    let gone = false;
    loadTurnstile().then((api) => {
      if (gone || !box.current) return;
      const id = api.render(box.current, {
        sitekey: siteKey,
        theme: document.documentElement.dataset.theme === 'light' ? 'light' : 'dark',
        size: 'flexible',
        callback: (token: string) => onToken(token),
        'expired-callback': () => onToken(null),
        'error-callback': () => { onToken(null); onFail(); },
      });
      widget.current = { api, id };
    }, () => { if (!gone) onFail(); });
    return () => {
      gone = true;
      if (widget.current) widget.current.api.remove(widget.current.id);
      widget.current = null;
      onToken(null);
    };
  }, [siteKey, onToken, onFail]);

  useEffect(() => {
    if (resetKey > 0 && widget.current) widget.current.api.reset(widget.current.id);
  }, [resetKey]);

  return <div ref={box} data-testid="turnstile" />;
}

export interface Captcha {
  /** The widget, or null when the server asks for no token. Render it in the form that sends the request. */
  field: JSX.Element | null;
  /** False while the server asks for a token and the widget has none yet. */
  ready: boolean;
  /** The token for one request. A token works once, so this also makes the widget get a new one. */
  take: () => string | null;
}

export function useCaptcha(): Captcha {
  const [siteKey, setSiteKey] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [resetKey, setResetKey] = useState(0);

  useEffect(() => { void turnstileSiteKey().then(setSiteKey); }, []);

  const onToken = useCallback((t: string | null) => { setToken(t); if (t) setFailed(false); }, []);
  const onFail = useCallback(() => setFailed(true), []);

  const take = () => {
    if (!siteKey) return null;
    setToken(null);
    setResetKey((k) => k + 1);
    return token;
  };

  const field = siteKey ? (
    <div style={{ margin: '4px 0 14px' }}>
      <Widget siteKey={siteKey} resetKey={resetKey} onToken={onToken} onFail={onFail} />
      {failed && !token && (
        <p role="alert" style={{ margin: '8px 0 0', fontSize: 12.5, color: 'var(--cr-fg-2)' }}>
          The check that you are a person did not load. Allow challenges.cloudflare.com in your browser, then reload the page.
        </p>
      )}
    </div>
  ) : null;

  return { field, ready: !siteKey || !!token, take };
}
