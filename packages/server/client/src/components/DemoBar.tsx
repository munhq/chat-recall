import { useState } from 'react';
import { postDemoEvent } from '../services/api';
import { Button } from './primitives';

/**
 * The bar of the demo session: says out loud that this history is a sample, and
 * gives the two ways out of it.
 *
 * It exists because a demo that looks like a real account is a demo that lies.
 * A visitor who searches, opens a conversation and clicks a control has no other
 * signal that the data is not theirs — the write guard answers 403, but only
 * after the click, and a refusal on its own reads like a broken app rather than
 * like a boundary.
 *
 * The state comes from the server (`me.demo`, read from the session's address),
 * never from a query parameter or a cookie the page could fake: the bar must
 * appear exactly when the guard is active, and nowhere else.
 *
 * Copy is counted once per press through `POST /api/demo/event`. The counter is
 * a hint for us, so a failed count must never block the clipboard.
 */
export default function DemoBar() {
  const [copied, setCopied] = useState(false);
  const [copyMsg, setCopyMsg] = useState('');

  const cmd = 'npx chat-recall init';

  const copy = async () => {
    void postDemoEvent('install_copy').catch(() => {});
    try {
      await navigator.clipboard.writeText(cmd);
      setCopied(true);
      setCopyMsg('Copied to clipboard');
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
      setCopyMsg('Could not copy. Select the text and press Ctrl+C.');
    }
  };

  return (
    <div className="cr-demobar" role="status" data-testid="demo-bar">
      <style>{CSS}</style>
      <div className="cr-sr-only" role="status" aria-live="polite">{copyMsg}</div>
      <span className="cr-demobar-dot" />
      <span className="cr-demobar-text">
        <strong>This is the demo.</strong>{' '}
        <span className="muted">Sample data from a made-up project. Install to see your own history:</span>{' '}
        <code>{cmd}</code>
      </span>
      <Button variant="ghost" size="sm" onClick={copy} data-testid="demo-copy">
        {copied ? 'Copied' : 'Copy'}
      </Button>
      <a className="cr-demobar-cta" href="/app" data-testid="demo-start">
        Start free
      </a>
    </div>
  );
}

/* Tokens only (--cr-*), like TrialBanner: a literal colour here would ignore
 * the theme and show a dark bar on a light page. */
const CSS = `
.cr-demobar {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  padding: 9px 12px; margin: 0; border-radius: 0;
  border-bottom: 1px solid var(--cr-brand-line);
  background: var(--cr-brand-surf);
  color: var(--cr-fg-1);
  font-size: 13px; line-height: 1.4;
}
.cr-demobar-dot {
  width: 7px; height: 7px; border-radius: 50%; flex: 0 0 auto;
  background: var(--cr-brand-500);
}
.cr-demobar-text { flex: 1 1 260px; min-width: 0; }
.cr-demobar-text .muted { color: var(--cr-fg-2); }
.cr-demobar-text code {
  padding: 1px 5px; border-radius: var(--cr-radius-sm);
  background: var(--cr-ink-1); border: 1px solid var(--cr-line-2);
  font-size: 12px; white-space: nowrap;
}
.cr-demobar-cta {
  flex: 0 0 auto; font-size: 13px; font-weight: 600;
  color: var(--cr-brand-500); text-decoration: none;
  white-space: nowrap;
}
.cr-demobar-cta:hover { text-decoration: underline; }
`;
