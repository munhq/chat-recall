import React from 'react';
import ReactDOM from 'react-dom/client';
import ErrorBoundary from './components/ErrorBoundary';
import { isCloud, isSignedIn, clearLegacyTokens } from './services/auth';
import { authorizeResumeUrl } from './utils/oauth-resume';
import './index.css';

// Browser telemetry → the Grafana Faro collector that the server names in
// /api/capabilities (FARO_URL of the pod), through @munhq/otel-kit/faro: errors,
// Web Vitals and the traceparent of each API call. Loaded after the first paint
// and in its own chunk, so it costs the sign-in screen nothing. A server with no
// FARO_URL answers null, and the client sends nothing.
void import('./services/api').then((api) => api.getCapabilities()).then(async (caps) => {
  if (!caps.faroUrl) return;
  const { initFaro } = await import('@munhq/otel-kit/faro');
  initFaro({ service: 'chat-recall', url: caps.faroUrl, traceCorsUrls: [window.location.origin] });
}).catch(() => { /* telemetry must never break the app */ });

/**
 * The three screens, each in its own chunk.
 *
 * They used to be three static imports, so ONE bundle held the dashboard, the
 * sign-in form and the device-approval card. A visitor with no session
 * downloaded the whole dashboard to look at a login form, and a visitor
 * approving a CLI login downloaded it to look at one card.
 *
 * Nothing is warmed ahead of the answer, on purpose. The session preflight in
 * index.html puts /api/auth/get-session in flight before this bundle has even
 * been parsed (services/auth.ts), so by the time the branch below runs the
 * answer is usually already here — and a guess would only trade one wasted
 * download for another.
 */
const App = React.lazy(() => import('./App'));
const AuthPage = React.lazy(() => import('./components/AuthPage'));
const DeviceApprovePage = React.lazy(() => import('./components/DeviceApprovePage'));
const ConsentPage = React.lazy(() => import('./components/ConsentPage'));

const root = ReactDOM.createRoot(document.getElementById('root')!);

function render(node: React.ReactNode) {
  root.render(
    <React.StrictMode>
      <ErrorBoundary>
        {/* Same surface as the pre-auth splash, so the wait for a screen chunk
            and the wait for the session answer look like one wait, not two. */}
        <React.Suspense fallback={<Splash />}>{node}</React.Suspense>
      </ErrorBoundary>
    </React.StrictMode>,
  );
}

// Cloud mode routing on first paint. Auth is the embedded better-auth
// provider (services/auth.ts) — the login form is ours, there is NO IdP
// redirect, so the URL (and any ?view=connect&device=… query from the
// installer) survives login untouched; the old Keycloak resume-query stash
// is gone with the redirect that required it.
//
//   /device?user_code=…  — CLI device-login approval. Needs a session first;
//                          logged-out visitors get the sign-in form, then the
//                          approve card (the URL is preserved).
//   ?view=connect        — the installer's token page: skip the marketing
//                          landing, go straight to sign-in, then the app.
//   logged out otherwise — the sign-in form. The marketing landing is NOT a
//                          React component any more: server.ts serves the
//                          static landing.html at '/' to anyone without a
//                          session cookie, and the SPA shell is only reached
//                          with a cookie, a query, or a non-'/' path. So
//                          anyone who gets this far asked for the app, and
//                          rendering a second landing here would both fork the
//                          design system and bounce them away from the thing
//                          they clicked.
//   logged in            — the app (a dead session 401s → handleUnauthorized
//                          returns here).
//
// The signed-in test is ASYNC now, because the session is an httpOnly cookie
// that script cannot read (services/auth.ts explains why). It was a synchronous
// localStorage lookup, which was fast and also wrong: it answered "is there a
// string in storage", which stayed true for revoked and expired sessions, so
// those users got the app shell and a wall of failing calls instead of a login
// form. One /api/auth/get-session call gets the real answer.
//
// The wait is covered by a neutral splash rather than a guess. Rendering the
// landing first and swapping to the app would show every returning user a flash
// of marketing copy for their own product.
const isDeviceVisit = window.location.pathname === '/device';

/** The consent step of an MCP connector. Its URL carries client_id and
 *  response_type too, so the authorize replay below must never run here: it
 *  would send the browser back to authorize, which sends it back here. */
const isConsentVisit = window.location.pathname.replace(/\/+$/, '') === '/consent';

/** Opens the page of a signed-in visitor. The app opens with its team already picked. */
async function openSignedIn() {
  if (!isConsentVisit && !isDeviceVisit) await (await import('./services/api')).chooseFirstTeam();
  render(signedInPage());
}

/** The page a signed-in visitor of this path sees. */
function signedInPage() {
  if (isConsentVisit) return <ConsentPage />;
  return isDeviceVisit ? <DeviceApprovePage /> : <App />;
}

/**
 * Step 4 of the connector flow: replay the authorize request now that a session
 * exists. Returns true when the browser is leaving, so the caller renders
 * nothing — painting the dashboard first would show a frame of an app the
 * visitor never asked for, on their way back to the client that sent them.
 *
 * This is the ONLY thing that finishes the flow. Without it a visitor from
 * claude.ai signed in, landed here, and the request they arrived with was
 * dropped in silence. See utils/oauth-resume.ts.
 */
function resumeAuthorizeIfPending(): boolean {
  if (isConsentVisit) return false;
  const url = authorizeResumeUrl();
  if (!url) return false;
  window.location.replace(url);
  return true;
}

/** Pre-auth splash. Deliberately not a spinner: at ~50ms a spinner is a flicker
 *  that reads as jank, while a still surface in the page background reads as
 *  the page still loading. Uses the theme tokens so it cannot flash white on a
 *  dark shell. */
function Splash() {
  return <div style={{ position: 'fixed', inset: 0, background: 'var(--cr-ink-0, #090D14)' }} aria-hidden="true" />;
}

if (isCloud()) {
  // Any pre-cookie token is dead weight from here on: nothing reads it, and a
  // 30-day-valid string sitting in a browser profile is a second credential for
  // the same account with none of the protection the cookie has.
  clearLegacyTokens();
  render(<Splash />);
  void isSignedIn().then((signedIn) => {
    if (signedIn) {
      if (resumeAuthorizeIfPending()) return;
      void openSignedIn();
    } else {
      // Both sign-in paths land here: the embedded email form keeps the URL, and
      // a social round trip comes back to '/app' carrying the same query
      // (postSignInPath in services/auth.ts). Either way the request is still in
      // the URL at this point, so one check covers both.
      const after = () => {
        if (resumeAuthorizeIfPending()) return;
        void openSignedIn();
      };
      render(<AuthPage onSuccess={after} />);
    }
  });
} else {
  render(<App />);
}
