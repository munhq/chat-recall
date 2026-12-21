import React from 'react';

interface State {
  hasError: boolean;
  error: Error | null;
  copied: boolean;
}

export default class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  State
> {
  state: State = { hasError: false, error: null, copied: false };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error, copied: false };
  }

  copyDetails = async () => {
    const text = `${this.state.error?.name || 'Error'}: ${this.state.error?.message || ''}\n${this.state.error?.stack || ''}`.trim();
    try {
      await navigator.clipboard.writeText(text);
      this.setState({ copied: true });
      window.setTimeout(() => this.setState({ copied: false }), 1600);
    } catch { /* ignore */ }
  };

  render() {
    if (this.state.hasError) {
      return (
        <div role="alert" style={{ padding: '2.5rem 1.5rem', maxWidth: 560, margin: '0 auto', color: 'var(--cr-fg-1)' }}>
          <h2 style={{ color: 'var(--cr-err-500)', margin: '0 0 8px' }}>This view could not load</h2>
          <p style={{ color: 'var(--cr-fg-2)', lineHeight: 1.55, margin: '0 0 18px' }}>
            Your synced data is safe. Reload the page or return to Home. If this keeps happening,
            copy the details below and send them to contact@chatrecall.dev.
          </p>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 16 }}>
            <button
              type="button"
              onClick={() => window.location.reload()}
              style={{
                padding: '0.55rem 1rem', background: 'var(--cr-brand-500)', border: 'none',
                borderRadius: 0, color: 'var(--cr-on-brand)', fontWeight: 600, cursor: 'pointer',
              }}
            >
              Reload page
            </button>
            <button
              type="button"
              onClick={() => { this.setState({ hasError: false, error: null }); window.location.replace('/app'); }}
              style={{
                padding: '0.55rem 1rem', background: 'transparent', border: '1px solid var(--cr-line-2)',
                borderRadius: 0, color: 'var(--cr-fg-1)', cursor: 'pointer',
              }}
            >
              Go to Home
            </button>
          </div>
          {this.state.error && (
            <details style={{ border: '1px solid var(--cr-line-1)', padding: '10px 12px', background: 'var(--cr-ink-1)' }}>
              <summary style={{ cursor: 'pointer', color: 'var(--cr-fg-2)', fontSize: 13 }}>Technical details</summary>
              <pre style={{ fontSize: 12, overflowX: 'auto', margin: '10px 0', color: 'var(--cr-fg-2)' }}>
                {this.state.error.message}
              </pre>
              <button
                type="button"
                onClick={() => void this.copyDetails()}
                style={{
                  padding: '4px 10px', background: 'transparent', border: '1px solid var(--cr-line-2)',
                  borderRadius: 0, color: 'var(--cr-fg-1)', fontSize: 12, cursor: 'pointer',
                }}
              >
                {this.state.copied ? 'Copied' : 'Copy details'}
              </button>
            </details>
          )}
        </div>
      );
    }
    return this.props.children;
  }
}
