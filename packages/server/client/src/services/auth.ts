/**
 * Cloud-mode auth against the server's EMBEDDED better-auth provider
 * (AUTH_PROVIDER=better-auth) — this replaced the Keycloak PKCE flow, so there
 * is no IdP redirect anymore: the login form is ours (components/AuthPage.tsx)
 * and the whole exchange stays on this origin under /api/auth/*.
 *
 * ── The session is an httpOnly cookie, NOT a stored token ───────────────────
 *
 * It used to be a Bearer token in localStorage, inherited from the Keycloak era
 * and carried through the better-auth migration out of momentum rather than
 * intent. That model rests on one assumption — that no script the app did not
 * ship ever runs on this origin — and it pays for a broken assumption with the
 * whole session, because any script on the page can read localStorage and post
 * the token somewhere else. A CSP now makes that hard (server.ts), but defense
 * in depth means not leaving the credential readable in the first place.
 *
 * An httpOnly cookie cannot be read by script at all. An injected script can
 * still make requests as the user while the page is open, which is bad, but it
 * cannot walk away with a credential that stays valid after the tab closes.
 *
 * The server needed no change to accept this: getSessionUser() forwards the raw
 * request headers to better-auth, which reads its own cookie. The bearer()
 * plugin stays mounted for the CLI and the MCP server, which are not browsers
 * and hold their tokens in a 600 file.
 *
 * The cost is that "am I signed in" stops being a synchronous localStorage read.
 * It is now one /api/auth/get-session call at boot (main.tsx). That is the
 * honest shape of the question — only the server ever knew the real answer, and
 * the old sync check was really asking "is there a string in localStorage",
 * which was true for revoked and expired sessions too.
 *
 * Enabled when VITE_CLOUD is set at build time (legacy builds that set
 * VITE_OIDC_ISSUER also count as cloud, so an old build recipe fails loud at
 * login rather than silently rendering the local no-auth app).
 */

import { checkoutReturnPath } from '../utils/checkout';
import { postAuthorizeSignInPath } from '../utils/oauth-resume';

const CLOUD = !!(import.meta.env.VITE_CLOUD || import.meta.env.VITE_OIDC_ISSUER);
// Both are pre-cookie storage keys. Nothing writes them any more; they are
// cleared on sight so a token minted before the cutover cannot sit in a browser
// profile for 30 days as a second, weaker credential for the same account.
const LEGACY_KEYS = ['chat-recall.session', 'chat-recall.oidc'];

export const isCloud = (): boolean => CLOUD;

/** Drop any pre-cookie token. Safe to call on every boot. */
export function clearLegacyTokens(): void {
  try { for (const k of LEGACY_KEYS) localStorage.removeItem(k); } catch { /* storage blocked */ }
}

/** /api/auth lives on the same origin as the API base. '' = same origin. */
function apiOrigin(): string {
  const base = import.meta.env.VITE_API_BASE || '/api';
  return base.replace(/\/api\/?$/, '');
}
const authUrl = (path: string) => `${apiOrigin()}/api/auth${path}`;

type SessionBody = { user?: { id?: string } } | null;

declare global {
  interface Window {
    /** Set by the preflight in index.html. See takePreflightSession(). */
    __crSession?: Promise<SessionBody>;
  }
}

/**
 * The session answer the HTML shell already asked for.
 *
 * WHY: this call used to start only after the main bundle had downloaded,
 * parsed and run, and the app can render nothing until it answers. That made
 * the boot four strictly serial steps — shell, bundle, session, data — on a
 * document whose whole reason for being 5KB is to reach the first paint early.
 * A tiny inline script in index.html now starts the request while the bundle is
 * still on the wire, so the two waits overlap instead of queueing.
 *
 * Two guards, both about being wrong rather than being slow:
 *
 *   The shell hardcodes a same-origin path. A build pointed at another API
 *   origin with VITE_API_BASE must ask that origin itself, so the preflight is
 *   ignored unless the URL it used is the URL this module would have used.
 *
 *   The promise is consumed once and then dropped. It is an answer from page
 *   load; a later caller asking "am I signed in" wants the answer now, and
 *   handing it a cached boot-time value is how a signed-out user keeps seeing
 *   the app.
 */
function takePreflightSession(): Promise<SessionBody> | null {
  if (authUrl('/get-session') !== '/api/auth/get-session') return null;
  const pending = window.__crSession;
  window.__crSession = undefined;
  return pending ?? null;
}

/** Ask the server directly. The preflight above is an optimisation over this. */
async function fetchSession(): Promise<SessionBody> {
  const res = await fetch(authUrl('/get-session'), {
    credentials: 'include',
    headers: { accept: 'application/json' },
  });
  if (!res.ok) return null;
  return (await res.json().catch(() => null)) as SessionBody;
}

/**
 * Ask the server whether this browser has a live session.
 *
 * The only source of truth. Returns false on any network or parse failure,
 * which is the safe direction: a false negative shows the public landing, a
 * false positive would render the app shell and then throw on every call.
 */
export async function isSignedIn(): Promise<boolean> {
  if (!CLOUD) return false;
  try {
    const body = await (takePreflightSession() ?? fetchSession());
    return !!body?.user?.id;
  } catch {
    return false;
  }
}

type AuthResult = { ok: true } | { ok: false; error: string };

/** Sign-in has a third outcome besides success and failure: the password was
 *  right and a second factor is still owed. */
export type SignInResult = AuthResult
  | { ok: false; needsTwoFactor: true; error: string }
  /** The password was right and the address is not confirmed. The server sent a new code. */
  | { ok: false; needsConfirmation: true; error: string };

/** The answers of the server when the Turnstile token is absent, spent or refused. */
const CAPTCHA_CODES = new Set(['MISSING_RESPONSE', 'VERIFICATION_FAILED', 'UNKNOWN_ERROR']);

/** The headers of a request to a route that asks for a Turnstile token (components/Turnstile.tsx). */
function captchaHeaders(token: string | null): Record<string, string> {
  return { 'content-type': 'application/json', ...(token ? { 'x-captcha-response': token } : {}) };
}

async function authError(res: Response, fallback: string): Promise<string> {
  const body = (await res.json().catch(() => null)) as { message?: string; error?: string; code?: string } | null;
  if (body?.code && CAPTCHA_CODES.has(body.code)) return 'The check that you are a person did not pass. Try again.';
  return body?.message || body?.error || `${fallback} (HTTP ${res.status})`;
}

/** Email + password sign-in. The session arrives as an httpOnly cookie; there
 *  is deliberately nothing to store on this side. */
export async function signInEmail(email: string, password: string, captcha: string | null = null): Promise<SignInResult> {
  const res = await fetch(authUrl('/sign-in/email'), {
    method: 'POST',
    credentials: 'include',
    headers: captchaHeaders(captcha),
    body: JSON.stringify({ email, password }),
  });
  if (res.ok) {
    // A 200 does NOT always mean signed in. With 2FA armed, better-auth answers
    // `{ twoFactorRedirect: true }` and issues no session — so a caller that
    // only checked res.ok would show a dashboard to someone holding half a
    // credential, which is the entire point of the second factor.
    const body = (await res.json().catch(() => null)) as { twoFactorRedirect?: boolean } | null;
    if (body?.twoFactorRedirect) return { ok: false, needsTwoFactor: true, error: '' };
    clearLegacyTokens();
    return { ok: true };
  }
  if (res.status === 403) {
    const body = (await res.clone().json().catch(() => null)) as { code?: string } | null;
    if (body?.code === 'EMAIL_NOT_VERIFIED') return { ok: false, needsConfirmation: true, error: '' };
  }
  return { ok: false, error: await authError(res, 'sign-in failed') };
}

/** Email + password sign-up. A server that sends mail gives no session here: it
 *  mails a 6-digit code, and verifyEmailWithOtp() brings the cookie. */
export async function signUpEmail(name: string, email: string, password: string, captcha: string | null = null): Promise<AuthResult> {
  const res = await fetch(authUrl('/sign-up/email'), {
    method: 'POST',
    credentials: 'include',
    headers: captchaHeaders(captcha),
    body: JSON.stringify({ name, email, password }),
  });
  if (res.ok) { clearLegacyTokens(); return { ok: true }; }
  return { ok: false, error: await authError(res, 'sign-up failed') };
}

/* ── Two-factor (TOTP) ────────────────────────────────────────────────────
 *
 * TOTP ONLY. No SMS: it is a paid service per message, it is the factor SIM-swap
 * defeats, and an authenticator app needs no third party at all — the code is
 * generated offline and verified against a secret the server already holds.
 *
 * Enrolment is deliberately two steps. `enable` returns the URI and the backup
 * codes but does NOT arm the factor; `verifyTotp` with a code from the app does.
 * A user who mis-scans the QR therefore finds out while they can still cancel,
 * instead of at their next sign-in with no way back in.
 */

/** What `enable` hands back: the otpauth:// URI for the QR, and the one-time
 *  recovery codes — shown once, because the server stores them hashed. */
export interface TwoFactorSetup { totpURI: string; backupCodes: string[] }

/** Start enrolment. Requires the password: without it, anyone with a borrowed
 *  session could bind their own authenticator to the account. */
export async function enableTwoFactor(password: string): Promise<{ ok: true; setup: TwoFactorSetup } | { ok: false; error: string }> {
  const res = await fetch(authUrl('/two-factor/enable'), {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  if (!res.ok) return { ok: false, error: await authError(res, 'could not start two-factor setup') };
  const body = (await res.json().catch(() => null)) as { totpURI?: string; backupCodes?: string[] } | null;
  if (!body?.totpURI) return { ok: false, error: 'the server returned no setup URI' };
  return { ok: true, setup: { totpURI: body.totpURI, backupCodes: body.backupCodes ?? [] } };
}

/**
 * Verify a six-digit code — the same call for two jobs.
 *
 * During enrolment it arms the factor. At sign-in it completes the login that
 * returned `twoFactorRedirect`. One endpoint, so there is one place a code is
 * checked and no second implementation to drift.
 */
export async function verifyTotp(code: string, trustDevice = false): Promise<AuthResult> {
  const res = await fetch(authUrl('/two-factor/verify-totp'), {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, trustDevice }),
  });
  if (res.ok) return { ok: true };
  return { ok: false, error: await authError(res, 'that code was not accepted') };
}

/** Sign in with a recovery code when the authenticator is gone. Each is single
 *  use — the reason `enable` shows them once and tells the user to keep them. */
export async function verifyBackupCode(code: string): Promise<AuthResult> {
  const res = await fetch(authUrl('/two-factor/verify-backup-code'), {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  if (res.ok) return { ok: true };
  return { ok: false, error: await authError(res, 'that recovery code was not accepted') };
}

/** Turn it off. Password again, for the same reason enabling needs one. */
export async function disableTwoFactor(password: string): Promise<AuthResult> {
  const res = await fetch(authUrl('/two-factor/disable'), {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  if (res.ok) return { ok: true };
  return { ok: false, error: await authError(res, 'could not turn off two-factor') };
}

/** Is it on for the signed-in user? Read from the session, so it cannot
 *  disagree with what the server will enforce at the next sign-in. */
export async function twoFactorEnabled(): Promise<boolean> {
  try {
    const res = await fetch(authUrl('/get-session'), { credentials: 'include' });
    if (!res.ok) return false;
    const body = (await res.json().catch(() => null)) as { user?: { twoFactorEnabled?: boolean } } | null;
    return body?.user?.twoFactorEnabled === true;
  } catch {
    return false;
  }
}

/**
 * The signed-in user's own profile fields.
 *
 * Read from `/get-session` rather than from a route of our own: better-auth
 * already owns this record, and a second read path is a second thing that can
 * disagree with what the server enforces. `twoFactorEnabled` comes from here for
 * exactly that reason (see twoFactorEnabled() above).
 */
export interface SessionUser {
  id: string;
  email: string;
  name: string;
  emailVerified: boolean;
  createdAt: string | null;
  twoFactorEnabled: boolean;
}

/** The profile of whoever holds this session, or null when nobody does. */
export async function getSessionUser(): Promise<SessionUser | null> {
  try {
    const res = await fetch(authUrl('/get-session'), {
      credentials: 'include',
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return null;
    const u = ((await res.json().catch(() => null)) as { user?: Record<string, unknown> } | null)?.user;
    if (!u?.id) return null;
    return {
      id: String(u.id),
      email: String(u.email ?? ''),
      name: String(u.name ?? ''),
      emailVerified: u.emailVerified === true,
      createdAt: typeof u.createdAt === 'string' ? u.createdAt : null,
      twoFactorEnabled: u.twoFactorEnabled === true,
    };
  } catch {
    return null;
  }
}

/** How this person signs in: 'credential' is a password, the others are services. Null when the server does not say. */
export async function signInMethods(): Promise<string[] | null> {
  try {
    const res = await fetch(authUrl('/list-accounts'), { credentials: 'include', headers: { accept: 'application/json' } });
    const list: unknown = res.ok ? await res.json() : null;
    if (!Array.isArray(list) || list.length === 0) return null;
    return list.map((a: { providerId?: unknown }) => String(a.providerId ?? ''));
  } catch {
    return null;
  }
}

/** Rename yourself. The only profile field that is ours to change without
 *  re-verifying something — the address is not, because changing it needs the
 *  new one confirmed first. */
export async function updateDisplayName(name: string): Promise<AuthResult> {
  const res = await fetch(authUrl('/update-user'), {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  if (res.ok) return { ok: true };
  return { ok: false, error: await authError(res, 'could not save your name') };
}

/**
 * Change the password, and sign the other browsers out.
 *
 * `revokeOtherSessions` defaults ON. Somebody who changes a password usually
 * suspects the old one, and leaving every other live session signed in makes the
 * change decorative against the one threat it is for.
 */
export async function changePassword(
  currentPassword: string,
  newPassword: string,
  revokeOtherSessions = true,
): Promise<AuthResult> {
  const res = await fetch(authUrl('/change-password'), {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ currentPassword, newPassword, revokeOtherSessions }),
  });
  if (res.ok) return { ok: true };
  return { ok: false, error: await authError(res, 'could not change your password') };
}

/**
 * Ask for a reset link.
 *
 * Resolves ok for ANY address, including one with no account. That is the
 * server's contract ("If this email exists in our system, check your email"),
 * and mirroring it here matters: a UI that said "no such user" would turn the
 * reset form into an account-enumeration oracle for anyone with a word list.
 */
export async function requestPasswordReset(email: string, captcha: string | null = null): Promise<AuthResult> {
  // /request-password-reset, NOT /forget-password. better-auth 1.6.27 answers
  // 404 on the older name — it survives only inside the rate limiter's path
  // matcher, so hitting it returns 429 under load and 404 otherwise, which
  // reads like a working endpoint right up until nobody gets an email.
  // Verified against production: /request-password-reset → 200.
  const res = await fetch(authUrl('/request-password-reset'), {
    method: 'POST',
    credentials: 'include',
    headers: captchaHeaders(captcha),
    body: JSON.stringify({ email, redirectTo: '/app?view=reset' }),
  });
  if (res.ok) return { ok: true };
  return { ok: false, error: await authError(res, 'could not send the reset link') };
}

/** Set a new password using the token from the emailed link. The token is
 *  single-use and expires after an hour, so a stale link fails here rather
 *  than silently doing nothing. */
export async function resetPassword(token: string, newPassword: string): Promise<AuthResult> {
  const res = await fetch(authUrl('/reset-password'), {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, newPassword }),
  });
  if (res.ok) { clearLegacyTokens(); return { ok: true }; }
  return { ok: false, error: await authError(res, 'could not reset the password') };
}

/**
 * Which social providers the SERVER has credentials for.
 *
 * Asked rather than assumed: a provider whose id or secret is missing is not
 * registered at all, so rendering its button would send the user to an IdP
 * error page. /api/capabilities is public and already reports authProvider, so
 * this costs no extra round trip beyond the one the shell makes anyway.
 * Returns [] on any failure — the email form always works, so the safe
 * direction is to show fewer options rather than broken ones.
 */
export async function socialProviders(): Promise<string[]> {
  const list = (await authCapabilities())?.socialProviders;
  return Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : [];
}

/** The public site key of the Turnstile widget, or null when the server asks for no token. */
export async function turnstileSiteKey(): Promise<string | null> {
  const key = (await authCapabilities())?.turnstileSiteKey;
  return typeof key === 'string' && key ? key : null;
}

type AuthCapabilities = { socialProviders?: unknown; turnstileSiteKey?: unknown } | null;
let capabilitiesOnce: Promise<AuthCapabilities> | null = null;

/** One request for the page; a failed one is asked again by the next caller. */
function authCapabilities(): Promise<AuthCapabilities> {
  if (!CLOUD) return Promise.resolve(null);
  capabilitiesOnce ??= fetch(`${apiOrigin()}/api/capabilities`, { headers: { accept: 'application/json' } })
    .then(async (res) => (res.ok ? ((await res.json()) as AuthCapabilities) : null))
    .catch(() => null)
    .then((body) => { if (!body) capabilitiesOnce = null; return body; });
  return capabilitiesOnce;
}

/**
 * Start a social sign-in. better-auth answers with a redirect URL rather than
 * redirecting itself, so the browser navigation happens here.
 *
 * `callbackURL` is where the IdP round trip lands the user afterwards. It must
 * be an app path, not the sign-in page, or a successful login bounces back to
 * a form that no longer applies.
 */
/**
 * Where the IdP round trip should land.
 *
 * '/app' unless the visitor arrived mid-purchase: a completed Stripe Checkout
 * carries a session_id that exists nowhere else and is the only route back to a
 * self-host licence serial, so signing in must not discard it. Anything else is
 * ignored — this builds the path, it never echoes arbitrary input.
 */
function postSignInPath(): string {
  // The MCP authorize request comes FIRST. A visitor sent here by claude.ai is
  // mid-authorization, and landing them on '/app' drops the request: the client
  // waits for a code that is never issued, while the user sees a working
  // dashboard and no error. See utils/oauth-resume.ts.
  return postAuthorizeSignInPath() ?? checkoutReturnPath() ?? invitationPath() ?? '/app';
}

/** An invited person comes back to the invitation after the sign-in. */
function invitationPath(): string | null {
  const invite = new URLSearchParams(window.location.search).get('invite');
  return invite ? `/app?view=team&invite=${encodeURIComponent(invite)}` : null;
}

export async function signInSocial(provider: string): Promise<AuthResult> {
  const res = await fetch(authUrl('/sign-in/social'), {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider, callbackURL: postSignInPath() }),
  });
  if (!res.ok) return { ok: false, error: await authError(res, `${provider} sign-in failed`) };
  const body = (await res.json().catch(() => null)) as { url?: string; redirect?: boolean } | null;
  if (!body?.url) return { ok: false, error: `${provider} did not return a redirect URL` };
  window.location.assign(body.url);
  return { ok: true };
}

/**
 * Ask for another confirmation mail.
 *
 * The one action available to an account that has signed up and not confirmed,
 * and it had no UI at all: the address could be a typo, the mail could be in
 * spam, or the first send could simply have failed, and the only recovery was to
 * make a second account.
 */
export async function resendVerificationEmail(email: string, captcha: string | null = null): Promise<AuthResult> {
  const res = await fetch(authUrl('/email-otp/send-verification-otp'), {
    method: 'POST',
    credentials: 'include',
    headers: captchaHeaders(captcha),
    body: JSON.stringify({ email, type: 'email-verification' }),
  });
  if (res.ok) return { ok: true };
  return { ok: false, error: await authError(res, 'could not resend the confirmation code') };
}

/**
 * Finish verification with the code from the mail.
 *
 * The whole reason a code beats a link for this product: it completes HERE,
 * in the tab the person signed up in, rather than in whichever browser their
 * mail client happens to open.
 */
export async function verifyEmailWithOtp(email: string, otp: string): Promise<AuthResult> {
  const res = await fetch(authUrl('/email-otp/verify-email'), {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, otp }),
  });
  if (res.ok) return { ok: true };
  return { ok: false, error: await authError(res, 'that code did not work') };
}

/** Approve or deny a CLI device-login request (?user_code=… on /device).
 *  GET /device first: it binds the pending code to THIS session, which the
 *  approve/deny endpoints require. Both calls carry the session cookie. */
/**
 * The ids that join a CLI login to its setup steps and to this browser: the
 * install id the CLI put in the link (`install=`), and the visitor id the site's
 * tracker keeps in this origin's storage (`_cq`). Each is sent only when it has
 * the expected shape; a browser that keeps no visitor id sends none.
 */
export function deviceFunnelHeaders(search: string, storage: Pick<Storage, 'getItem'> | null): Record<string, string> {
  const h: Record<string, string> = {};
  const install = new URLSearchParams(search).get('install') ?? '';
  if (/^[A-Za-z0-9_-]{16,64}$/.test(install)) h['x-install-id'] = install;
  let visitor = '';
  try { visitor = storage?.getItem('_cq') ?? ''; } catch { visitor = ''; }
  if (/^[A-Za-z0-9_-]{8,64}$/.test(visitor)) h['x-visitor-id'] = visitor;
  return h;
}

export async function deviceDecision(userCode: string, approve: boolean, funnelHeaders: Record<string, string> = {}): Promise<AuthResult> {
  const init: RequestInit = {
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
  };
  const verify = await fetch(authUrl(`/device?user_code=${encodeURIComponent(userCode)}`), init);
  if (!verify.ok) return { ok: false, error: await authError(verify, 'device code lookup failed') };
  const res = await fetch(authUrl(approve ? '/device/approve' : '/device/deny'), {
    ...init,
    headers: { 'content-type': 'application/json', ...funnelHeaders },
    method: 'POST',
    body: JSON.stringify({ userCode }),
  });
  if (res.ok) return { ok: true };
  return { ok: false, error: await authError(res, approve ? 'approval failed' : 'deny failed') };
}

/**
 * The answer to an MCP connector's request for access (the /consent page).
 *
 * `oauthQuery` is the signed query better-auth put on the consent URL, sent
 * back as it came: the server checks its signature, so a page cannot widen
 * the request. On success the server names the client's callback, and the
 * browser goes there with the code or with the refusal.
 */
export async function consentDecision(oauthQuery: string, accept: boolean): Promise<{ ok: true; redirect: string } | { ok: false; error: string }> {
  const res = await fetch(authUrl('/oauth2/consent'), {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accept, oauth_query: oauthQuery }),
  });
  if (!res.ok) return { ok: false, error: await authError(res, 'the answer was not saved') };
  const data = await res.json().catch(() => null) as { redirect_uri?: string; url?: string } | null;
  const redirect = data?.redirect_uri ?? data?.url;
  return redirect ? { ok: true, redirect } : { ok: false, error: 'The server did not say where to go next. Start the connection again from the assistant.' };
}

/** The public name of an OAuth client, for the consent page. Null when the server does not know it. */
export async function oauthClientName(clientId: string): Promise<string | null> {
  const res = await fetch(authUrl(`/oauth2/public-client?client_id=${encodeURIComponent(clientId)}`), { credentials: 'include' }).catch(() => null);
  if (!res?.ok) return null;
  const data = await res.json().catch(() => null) as { client_name?: string; name?: string } | null;
  return data?.client_name ?? data?.name ?? null;
}

/** Called by api.ts when a cloud API call comes back 401: the session is gone
 *  server-side. Return to the front door rather than leaving a half-dead app.
 *
 *  Guarded against a redirect loop — the landing itself makes no authenticated
 *  calls, but a 401 storm from a background poller must not re-trigger this
 *  once we are already on the way out. */
let leaving = false;
export function handleUnauthorized(): void {
  if (!CLOUD || leaving) return;
  leaving = true;
  clearLegacyTokens();
  // Carry a completed Stripe Checkout through the sign-in bounce.
  //
  // The session_id in the purchase redirect is the ONLY way back to a self-host
  // buyer's licence serial, and it exists nowhere else. Dropping it on a 401 —
  // which is likely, since checkout returns before the session settles — left a
  // paying customer with no route to the thing they bought. It is not a
  // credential for anything but its own purchase, so preserving it grants
  // nothing extra.
  window.location.assign(checkoutReturnPath() ?? '/');
}

export function logout(): void {
  clearLegacyTokens();
  if (!CLOUD) { window.location.assign('/'); return; }
  // Revoke server-side, THEN leave. Unlike the old token model there is nothing
  // we can delete locally to end the session, so a redirect that races the
  // revoke would leave a live cookie behind on a shared machine. The catch
  // keeps a failed revoke from stranding the user in a signed-in-looking app.
  void fetch(authUrl('/sign-out'), {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
    .catch(() => {})
    .finally(() => window.location.assign('/'));
}
