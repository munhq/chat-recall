import React from 'react';
import { Button, Plate } from './primitives';
import { CopyPrompt } from './WorkParts';

interface State { error: Error | null }

/** What a view shows after a fault in its own code. */
export default class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="cr-page" role="alert">
        <div className="cr-page-in" data-narrow>
          <Plate title="This page did not load">
            <p>Your data is safe. If this happens again, send the details to contact@chatrecall.dev.</p>
            <div className="cr-cv-actions">
              <Button variant="primary" onClick={() => window.location.reload()}>Reload</Button>
              <Button onClick={() => window.location.replace('/app')}>Open Home</Button>
              <CopyPrompt text={`${error.name}: ${error.message}\n${error.stack ?? ''}`.trim()} label="Copy the details" variant="secondary" />
            </div>
            <pre className="cr-error-text">{error.message}</pre>
          </Plate>
        </div>
      </div>
    );
  }
}
