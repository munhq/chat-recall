// The bar of the demo. The server says that this is the demo (`me.demo`).
import { useState } from 'react';
import { postDemoEvent } from '../services/api';
import { Button } from './primitives';

const COMMAND = 'npx chat-recall init';

export default function DemoBar() {
  const [state, setState] = useState<'copied' | 'failed' | null>(null);
  const copy = async () => {
    void postDemoEvent('install_copy').catch(() => { /* the count is only a hint */ });
    try {
      await navigator.clipboard.writeText(COMMAND);
      setState('copied');
    } catch {
      setState('failed');
    }
    window.setTimeout(() => setState(null), 2000);
  };
  return (
    <div className="cr-bar cr-demobar" role="status" data-testid="demo-bar">
      <span><strong>This is the demo.</strong> The data is a sample. To see your own, run <code>{COMMAND}</code></span>
      <Button size="sm" onClick={() => void copy()} data-testid="demo-copy">{state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy'}</Button>
      <a className="cr-btn" data-variant="primary" data-size="sm" href="/app" data-testid="demo-start">Start free</a>
    </div>
  );
}
