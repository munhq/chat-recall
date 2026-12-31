// The two pages in front of the app: confirm the address, and choose a plan.
import { useEffect, useState, type FormEvent } from 'react';
import { FREE_PLAN_KEEPS, freePlanFacts } from '@chat-recall/engine/core/free-plan.js';
import { createTeam, getEntitlement, getMe, getPlan, type Entitlement, type PlanInfo } from '../services/api';
import { logout, resendVerificationEmail, verifyEmailWithOtp } from '../services/auth';
import Hallway from './Hallway';
import PlanPicker from './PlanPicker';
import { Button, Input } from './primitives';
import { useCaptcha } from './Turnstile';
import { plural } from './WorkParts';

const SignOut = () => <button type="button" className="cr-link" onClick={() => logout()} data-testid="gate-signout">Sign out</button>;

export function ConfirmEmailScreen() {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [said, setSaid] = useState<{ ok?: string; error?: string }>({});
  const [busy, setBusy] = useState(false);
  const captcha = useCaptcha();
  useEffect(() => { getMe().then((me) => setEmail(me.user.email ?? '')).catch(() => { /* the page names no address */ }); }, []);
  const resend = async () => {
    setBusy(true);
    const r = await resendVerificationEmail(email, captcha.take());
    setBusy(false);
    setSaid(r.ok ? { ok: 'We sent a new code.' } : { error: r.error });
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const r = await verifyEmailWithOtp(email, code.trim());
    // The server starts the trial on the next request, so the app loads again.
    if (r.ok) return window.location.reload();
    setBusy(false);
    setSaid({ error: r.error });
  };
  return (
    <Hallway title="Confirm your email" lead={<>We sent a code with 6 digits to {email ? <b>{email}</b> : 'your address'}. Your trial starts when you type it here.</>} data-testid="confirm-email-screen" foot={<SignOut />}>
      <form className="cr-acc-form" onSubmit={(e) => void submit(e)}>
        <label htmlFor="otp">Code</label>
        <Input id="otp" className="cr-code-input" autoFocus inputMode="numeric" autoComplete="one-time-code" placeholder="123456" value={code} onChange={(e) => setCode(e.target.value.replace(/\s/g, ''))} data-testid="otp-input" />
        {said.error && <p role="alert" className="cr-work-error">{said.error}</p>}
        {said.ok && <p role="status" className="cr-set-done" data-testid="resent">{said.ok}</p>}
        <Button type="submit" variant="primary" size="lg" disabled={busy || !email || code.trim().length < 6} data-testid="verify-otp">{busy ? 'Wait…' : 'Confirm'}</Button>
      </form>
      <p className="cr-dec-note">No email after a minute? Look in the spam folder.</p>
      {captcha.field}
      <Button disabled={busy || !email || !captcha.ready} onClick={() => void resend()} data-testid="resend-verification">Send a new code</Button>
    </Hallway>
  );
}

/** Why this page is here. */
function reason(ent: Partial<Entitlement> | null): string {
  if (ent?.status === 'trialing') return 'Your trial has ended';
  if (ent?.status === 'past_due') return 'Your last payment did not go through';
  if (ent?.status === 'canceled' || ent?.hasSubscription) return 'Your subscription has ended';
  return 'Choose a plan';
}

export function SubscribeScreen() {
  const [plan, setPlan] = useState<PlanInfo | null>(null);
  const [ent, setEnt] = useState<Partial<Entitlement> | null>(null);
  const [hasTeam, setHasTeam] = useState<boolean | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    getEntitlement().then(setEnt).catch(() => setEnt(null));
    getPlan().then(setPlan).catch(() => { /* the title then names no number of days */ });
    getMe().then((me) => setHasTeam(me.teams.length > 0)).catch(() => setHasTeam(false));
  }, []);
  const free = freePlanFacts(ent?.freePlan);
  const freeLine = `${plural(free.machines, 'computer')}, and search in the last ${plural(free.searchDays, 'day')}`;
  const start = async () => {
    setBusy(true);
    setError('');
    try {
      const me = await getMe();
      if (me.teams.length === 0) await createTeam(me.user.email?.split('@')[0]?.replace(/[^a-z0-9]/gi, '') || 'workspace');
      window.location.reload();
    } catch (e) {
      setBusy(false);
      setError(e instanceof Error ? e.message : 'The workspace was not made.');
    }
  };
  if (hasTeam === null) return <Hallway title="Loading…" />;
  if (hasTeam) {
    return (
      <Hallway wide title={reason(ent)} lead={<>You are on the Free plan: {freeLine}. {FREE_PLAN_KEEPS}</>} foot={<SignOut />}>
        <PlanPicker />
      </Hallway>
    );
  }
  return (
    <Hallway title={plan?.freeTrialDays ? `Try Solo free for ${plural(plan.freeTrialDays, 'day')}` : 'Set up your account'} lead={<>No card is needed. {plan?.freeTrialDays ? 'After the trial you are on the Free plan' : 'You start on the Free plan'}: {freeLine}.</>} foot={<SignOut />}>
      {error && <p role="alert" className="cr-work-error">{error}</p>}
      <Button variant="primary" size="lg" disabled={busy} onClick={() => void start()}>{busy ? 'Wait…' : 'Start'}</Button>
    </Hallway>
  );
}
