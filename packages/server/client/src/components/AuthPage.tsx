import { useState, useEffect, type JSX } from 'react';
import { signInEmail, signUpEmail, requestPasswordReset, resetPassword, socialProviders, signInSocial, verifyTotp, verifyBackupCode } from '../services/auth'
import { verifyEmailWithOtp, resendVerificationEmail } from '../services/auth';
import Hallway from './Hallway';
import { Button, Input } from './primitives';
import { useCaptcha } from './Turnstile';

/**
 * Provider marks, inline so the page needs no icon dependency and no network
 * request before it can render its own buttons.
 *
 * Google's mark keeps its four official brand colours: their guidelines require
 * the unmodified logo, and a monochrome version is the thing that gets a sign-in
 * button rejected in review. GitHub's is single-colour by design and inherits
 * currentColor, so it follows the theme.
 */
const PROVIDER_MARK: Record<string, JSX.Element> = {
  google: (
    <svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#4285F4" d="M45.1 24.5c0-1.6-.1-3.1-.4-4.5H24v8.5h11.8c-.5 2.7-2 5-4.4 6.6v5.5h7.1c4.1-3.8 6.6-9.4 6.6-16.1z" />
      <path fill="#34A853" d="M24 46c5.9 0 10.9-2 14.5-5.4l-7.1-5.5c-2 1.3-4.5 2.1-7.4 2.1-5.7 0-10.5-3.8-12.2-9H4.5v5.7C8.1 41.1 15.4 46 24 46z" />
      <path fill="#FBBC05" d="M11.8 28.2c-.4-1.3-.7-2.7-.7-4.2s.2-2.9.7-4.2v-5.7H4.5C3 17.1 2.1 20.4 2.1 24s.9 6.9 2.4 9.9l7.3-5.7z" />
      <path fill="#EA4335" d="M24 10.8c3.2 0 6.1 1.1 8.4 3.3l6.3-6.3C34.9 4.2 29.9 2 24 2 15.4 2 8.1 6.9 4.5 14.1l7.3 5.7c1.7-5.2 6.5-9 12.2-9z" />
    </svg>
  ),
  github: (
    <svg width="20" height="20" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
    </svg>
  ),
};

const PROVIDER_LABEL: Record<string, string> = { github: 'GitHub', google: 'Google' };

/**
 * What better-auth left in the URL after its /reset-password/:token redirect.
 *
 * It redirects to the callback with "{ token }" when the token is good and
 * "{ error: 'INVALID_TOKEN' }" when it is expired or already spent. Reading
 * only the token would drop that second case silently onto the sign-in form,
 * which reads as "my link did nothing" — the one moment a user needs to be
 * told to request a fresh one.
 */
function resetParamsFromUrl(): { token: string | null; error: string | null } {
  try {
    const p = new URLSearchParams(window.location.search);
    return { token: p.get('token'), error: p.get('error') };
  } catch { return { token: null, error: null }; }
}

type Mode = 'signin' | 'signup' | 'forgot' | 'reset' | 'verify' | 'twofactor';

/**
 * Email + password sign-in / sign-up / password reset for cloud mode. This form
 * replaced the Keycloak-hosted login page: the exchange runs against our own
 * /api/auth/* endpoints and never leaves this origin.
 * On success the session token is already stored — the caller re-renders
 * the app (no redirect, so any query string like ?view=connect survives).
 *
 * The reset half is entered two ways: the user clicks "Forgot your password?"
 * (mode 'forgot' → we mail a link), or they arrive from that link carrying a
 * ?token= (mode 'reset' → they choose a new password). Landing straight in
 * 'reset' when a token is present is what makes the emailed link work without
 * a separate route or page.
 */
export default function AuthPage({ onSuccess, initialMode = 'signin' }: {
  onSuccess: () => void;
  initialMode?: 'signin' | 'signup';
}) {
  const [{ token: resetToken, error: linkError }] = useState(resetParamsFromUrl);
  const [mode, setMode] = useState<Mode>(resetToken ? 'reset' : linkError ? 'forgot' : initialMode);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(
    linkError ? 'This link is too old, or it was used already. Ask for a new one.' : null,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [providers, setProviders] = useState<string[]>([]);
  const signup = mode === 'signup';
  const forgot = mode === 'forgot';
  const resetting = mode === 'reset';
  const verifying = mode === 'verify';
  const [otp, setOtp] = useState('');
  /* The second factor. "twoFa" is the six digits from the authenticator;
   * "useBackup" swaps the field for a recovery code, which is the only way back
   * in for someone whose phone is gone. */
  const twofactor = mode === 'twofactor';
  const [twoFa, setTwoFa] = useState('');
  const [useBackup, setUseBackup] = useState(false);

  // The routes of these four modes ask for a Turnstile token. On the code screen only "Send another code" needs it.
  const captcha = useCaptcha();
  const captchaMode = mode === 'signin' || signup || forgot || verifying;
  const waitsForCaptcha = captchaMode && !verifying && !captcha.ready;

  const go = (m: Mode) => { setMode(m); setError(null); setNotice(null); };

  // Ask once at mount. The email form renders immediately regardless, so a slow
  // or failed capabilities call delays nothing — the buttons just appear late
  // or not at all, which is the right failure direction.
  useEffect(() => { void socialProviders().then(setProviders); }, []);

  const social = async (provider: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const r = await signInSocial(provider);
    // On success the browser is already navigating to the IdP, so leaving busy
    // set is deliberate: it stops a second click landing mid-redirect.
    if (!r.ok) { setBusy(false); setError(r.error); }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || waitsForCaptcha) return;
    setBusy(true);
    setError(null);
    setNotice(null);

    if (forgot) {
      const r = await requestPasswordReset(email.trim(), captcha.take());
      setBusy(false);
      // Deliberately the same message whether or not the account exists — see
      // requestPasswordReset() on why this must not confirm an address.
      if (r.ok) setNotice('If this address has an account, the link arrives in a minute. It works for one hour.');
      else setError(r.error);
      return;
    }

    if (resetting) {
      const r = await resetPassword(resetToken || '', password);
      setBusy(false);
      if (r.ok) {
        // Resetting does not sign you in, so send them to a clean sign-in form
        // rather than the app — and drop the spent token from the URL so a
        // refresh does not retry it and show a confusing "invalid token".
        window.history.replaceState({}, '', window.location.pathname);
        setPassword('');
        go('signin');
        setNotice('Your password is changed. Sign in with it.');
      } else setError(r.error);
      return;
    }

    if (twofactor) {
      const code = twoFa.trim();
      const r = useBackup ? await verifyBackupCode(code) : await verifyTotp(code);
      setBusy(false);
      if (r.ok) onSuccess();
      else setError(r.error);
      return;
    }

    if (verifying) {
      const r = await verifyEmailWithOtp(email.trim(), otp.trim());
      setBusy(false);
      if (r.ok) onSuccess();
      else setError(r.error);
      return;
    }

    const r = signup
      ? await signUpEmail(name.trim() || email.split('@')[0], email.trim(), password, captcha.take())
      : await signInEmail(email.trim(), password, captcha.take());
    setBusy(false);
    if (!r.ok) {
      // The password was right and a second factor is owed. Not an error: show
      // the code field instead of a red message the user cannot act on.
      if ('needsTwoFactor' in r && r.needsTwoFactor) {
        setPassword('');
        setTwoFa('');
        setUseBackup(false);
        go('twofactor');
        return;
      }
      // The address was never confirmed. The server sent a new code with this
      // answer, and the code signs the person in.
      if ('needsConfirmation' in r && r.needsConfirmation) {
        setOtp('');
        go('verify');
        setNotice('Confirm your address first. We sent you a new code.');
        return;
      }
      setError(r.error);
      return;
    }

    // A NEW EMAIL ACCOUNT MUST CONFIRM ITS ADDRESS, and this screen is the only
    // place that can ask. ensureTrial refuses to grant a trial to a tenant with
    // no verified member — "No trial until an address is confirmed", the
    // anti-abuse gate — so signing up and walking straight into the app produced
    // an account that worked and had nothing: no trial, and every paid feature
    // answering 402 for a reason the user was never told.
    //
    // Social sign-in does not come through here: the provider vouches for the
    // address, better-auth marks it verified, and the trial lands immediately.
    // That asymmetry is exactly why the email path needed its own step.
    if (signup) {
      setOtp('');
      go('verify');
      return;
    }
    onSuccess();
  };

  /** Send another code. The first one can land in spam or simply fail to send. */
  const resend = async () => {
    if (busy || !captcha.ready) return;
    setBusy(true); setError(null); setNotice(null);
    const r = await resendVerificationEmail(email.trim(), captcha.take());
    setBusy(false);
    if (r.ok) setNotice('We sent a new code.');
    else setError(r.error);
  };

  const heading = twofactor ? 'Type your code'
    : verifying ? 'Confirm your email'
      : resetting ? 'Choose a new password'
        : forgot ? 'Reset your password'
          : signup ? 'Create your account' : 'Sign in';
  const lead = twofactor ? (useBackup ? 'Use one of the recovery codes that you saved. Each code works one time.' : 'Your authenticator app shows a code with 6 digits.')
    : verifying ? <>We sent a code with 6 digits to <b>{email}</b>. Your free trial of Solo starts when you type it here. No card is needed.</>
      : resetting ? null
        : forgot ? 'We send you a link to choose a new password.'
          : signup ? 'Find everything you did with Claude Code, Codex, Cursor and your other AI coding tools. Free, with no card.' : null;
  const cta = verifying || twofactor ? 'Confirm' : resetting ? 'Save the password' : forgot ? 'Send the link' : signup ? 'Create the account' : 'Sign in';
  const link = (text: string, onClick: () => void, disabled = false) => <button type="button" className="cr-link" disabled={disabled} onClick={onClick}>{text}</button>;

  return (
    <Hallway
      title={heading}
      lead={lead}
      data-testid={`auth-${mode}`}
      foot={mode === 'signin' ? link('New here? Create an account', () => go('signup')) : signup ? link('You have an account? Sign in', () => go('signin')) : link('Back to sign in', () => go('signin'))}
    >
      {(mode === 'signin' || signup) && providers.length > 0 && (
        <div className="cr-hall-social">
          {providers.map((p) => (
            <Button key={p} size="lg" disabled={busy} onClick={() => void social(p)}>{PROVIDER_MARK[p]}Continue with {PROVIDER_LABEL[p] || p}</Button>
          ))}
          <p>or use your email</p>
        </div>
      )}
      <form className="cr-acc-form" onSubmit={(e) => void submit(e)}>
        {signup && (
          <>
            <label htmlFor="auth-name">Name</label>
            <Input id="auth-name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
          </>
        )}
        {verifying && (
          <>
            <label htmlFor="auth-otp">Code from the email</label>
            <Input id="auth-otp" className="cr-code-input" value={otp} onChange={(e) => setOtp(e.target.value.replace(/\s/g, ''))} inputMode="numeric" autoComplete="one-time-code" autoFocus required minLength={6} maxLength={8} placeholder="123456" />
          </>
        )}
        {twofactor && (
          <>
            <label htmlFor="auth-2fa">{useBackup ? 'Recovery code' : 'Code from the app'}</label>
            <Input key={String(useBackup)} id="auth-2fa" className="cr-code-input" value={twoFa} onChange={(e) => setTwoFa(e.target.value)} inputMode={useBackup ? 'text' : 'numeric'} autoComplete="one-time-code" autoFocus required placeholder={useBackup ? '' : '123456'} />
          </>
        )}
        {!resetting && !verifying && !twofactor && (
          <>
            <label htmlFor="auth-email">Email</label>
            <Input id="auth-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" required placeholder="you@example.com" />
          </>
        )}
        {!forgot && !verifying && !twofactor && (
          <>
            <div className="cr-hall-label">
              <label htmlFor="auth-password">{resetting ? 'New password' : 'Password'}</label>
              {mode === 'signin' && link('Forgot it?', () => go('forgot'))}
            </div>
            <Input id="auth-password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={signup || resetting ? 'new-password' : 'current-password'} required minLength={12} />
            {(signup || resetting) && <p className="cr-dec-note">At least 12 characters.</p>}
          </>
        )}
        {error && <p role="alert" className="cr-work-error">{error}</p>}
        {notice && <p role="status" className="cr-set-done">{notice}</p>}
        {captchaMode && captcha.field}
        <Button type="submit" variant="primary" size="lg" disabled={busy || waitsForCaptcha}>{busy ? 'Wait…' : cta}</Button>
      </form>
      {verifying && <p className="cr-hall-more">No email after a minute? Look in the spam folder, or {link('send a new code', () => void resend(), busy || !captcha.ready)}.</p>}
      {twofactor && <p className="cr-hall-more">{link(useBackup ? 'Use the authenticator app' : 'No phone? Use a recovery code', () => { setUseBackup(!useBackup); setTwoFa(''); setError(null); })}</p>}
    </Hallway>
  );
}
