// The person, their plan and their data. The computers have a page of their own.
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { FREE_PLAN_KEEPS, freePlanFacts } from '@chat-recall/engine/core/free-plan.js';
import {
  DELETE_ACCOUNT_PHRASE, DELETE_ALL_PHRASE, dataExportUrl, deleteAccount, deleteAllData, getEntitlement, getFleetHealth, openBillingPortal,
  type Entitlement,
} from '../services/api';
import {
  changePassword, disableTwoFactor, enableTwoFactor, getSessionUser, logout, resendVerificationEmail, signInMethods, updateDisplayName, verifyTotp,
  type SessionUser, type TwoFactorSetup,
} from '../services/auth';
import { useUrlState } from '../services/url-state';
import { formatMB } from '../utils/bytes';
import { completedCheckoutSessionId } from '../utils/checkout';
import { daysLeft, planName } from '../utils/plan-words';
import LicenceDeliveryPanel from './LicenceDelivery';
import PlanPicker from './PlanPicker';
import { Avatar, Button, Chip, Input, Page, Plate } from './primitives';
import { useCaptcha } from './Turnstile';
import { CopyPrompt, plural } from './WorkParts';

const words = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);
const day = (at: number | string) => new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });

export default function AccountPage({ onOpenComputers }: { onOpenComputers: () => void }) {
  const [show, setShow] = useUrlState('show', '', { valid: (v) => v === 'plans', clearOnUnmount: true });
  const [user, setUser] = useState<SessionUser | null>(null);
  const [methods, setMethods] = useState<string[] | null>(null);
  const [ent, setEnt] = useState<Entitlement | null>(null);
  const [error, setError] = useState('');
  const [checkout] = useState(() => completedCheckoutSessionId());
  useEffect(() => {
    void getSessionUser().then(setUser);
    void signInMethods().then(setMethods);
    getEntitlement().then(setEnt).catch((e) => setError(words(e, 'Your plan did not load.')));
  }, []);
  return (
    <Page title="Account" data-testid="account-page" tools={<Button onClick={() => logout()} data-testid="account-signout">Sign out</Button>}>
      {checkout && <LicenceDeliveryPanel sessionId={checkout} />}
      {show === 'plans' && (
        <Plate title="Plans" tools={<button type="button" className="cr-link" onClick={() => setShow('')}>Close</button>}><PlanPicker onTrial={ent?.onTrial} /></Plate>
      )}
      <div className="cr-cols">
        <div>
          {user ? <Profile user={user} onChange={setUser} /> : <Plate title="Profile"><p role="status" className="cr-cv-quiet">Loading…</p></Plate>}
          {user && <Password methods={methods} />}
          {user && <TwoFactor on={user.twoFactorEnabled} hasPassword={!methods || methods.includes('credential')} onChange={(on) => setUser({ ...user, twoFactorEnabled: on })} />}
        </div>
        <div>
          <Plan ent={ent} error={error} open={show === 'plans'} onPlans={() => setShow('plans')} />
          <Computers onOpen={onOpenComputers} />
          <Data subscribed={!!ent?.hasSubscription && ent.entitled !== false} />
        </div>
      </div>
    </Page>
  );
}

function Said({ ok, error }: { ok?: string; error?: string }) {
  return <>{ok && <p role="status" className="cr-set-done">{ok}</p>}{error && <p role="alert" className="cr-work-error">{error}</p>}</>;
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return <li className="cr-row cr-set-row"><b>{name}</b><span>{children}</span></li>;
}

function Profile({ user, onChange }: { user: SessionUser; onChange: (u: SessionUser) => void }) {
  const [name, setName] = useState(user.name);
  const [said, setSaid] = useState<{ ok?: string; error?: string }>({});
  const [sent, setSent] = useState(false);
  const captcha = useCaptcha();
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const r = await updateDisplayName(name.trim());
    if (r.ok) onChange({ ...user, name: name.trim() });
    setSaid(r.ok ? { ok: 'Name saved.' } : { error: r.error });
  };
  const resend = async () => {
    const r = await resendVerificationEmail(user.email, captcha.take());
    setSent(r.ok);
    setSaid(r.ok ? { ok: 'We sent a new code. It works for 15 minutes.' } : { error: r.error });
  };
  return (
    <Plate title="Profile" data-testid="account-profile">
      <div className="cr-acc-who"><Avatar name={user.name || user.email} size={48} /><div><b>{user.name || user.email.split('@')[0]}</b><span>{user.email}</span></div></div>
      {!user.emailVerified && (
        <div className="cr-set-warn">
          <p>Your email address is not confirmed. The trial starts when you confirm it.</p>
          {!sent && captcha.field}
          <Button disabled={sent || !captcha.ready} onClick={() => void resend()}>{sent ? 'Code sent' : 'Send a new code'}</Button>
        </div>
      )}
      <form className="cr-acc-form" onSubmit={(e) => void save(e)}>
        <label htmlFor="acc-name">Name</label>
        <div className="cr-acc-line">
          <Input id="acc-name" autoComplete="name" value={name} onChange={(e) => { setName(e.target.value); setSaid({}); }} />
          <Button type="submit" disabled={!name.trim() || name.trim() === user.name}>Save</Button>
        </div>
      </form>
      <Said {...said} />
      <p className="cr-dec-note">To change the email address, write to <a href="mailto:contact@chatrecall.dev">contact@chatrecall.dev</a>.{user.createdAt && ` Account since ${day(user.createdAt)}.`}</p>
    </Plate>
  );
}

const PROVIDER: Record<string, string> = { google: 'Google', github: 'GitHub', credential: 'your password' };

function Password({ methods }: { methods: string[] | null }) {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ ok?: string; error?: string }>({});
  const close = () => { setOpen(false); setNow(''); setNext(''); setAgain(''); };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (next.length < 12) return setSaid({ error: 'Use at least 12 characters.' });
    if (next !== again) return setSaid({ error: 'The two new passwords are not the same.' });
    setBusy(true);
    const r = await changePassword(now, next);
    setBusy(false);
    if (r.ok) close();
    setSaid(r.ok ? { ok: 'Password changed. Every other browser is signed out.' } : { error: r.error });
  };
  if (methods && !methods.includes('credential')) {
    return <Plate title="Password"><p className="cr-dec-note">You sign in with {methods.map((m) => PROVIDER[m] ?? m).join(' and ')}, so this account has no password.</p></Plate>;
  }
  return (
    <Plate title="Password" tools={!open && <Button size="sm" onClick={() => { setOpen(true); setSaid({}); }}>Change it</Button>} data-testid="account-password">
      {open && (
        <form className="cr-acc-form" onSubmit={(e) => void save(e)}>
          <label htmlFor="acc-now">Password now</label>
          <Input id="acc-now" type="password" autoComplete="current-password" value={now} onChange={(e) => setNow(e.target.value)} />
          <label htmlFor="acc-next">New password, at least 12 characters</label>
          <Input id="acc-next" type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
          <label htmlFor="acc-again">New password again</label>
          <Input id="acc-again" type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
          <p className="cr-dec-note">The change signs out every other browser.</p>
          <div className="cr-cv-actions"><Button type="submit" variant="primary" disabled={busy || !now || !next || !again}>{busy ? 'Saving…' : 'Change the password'}</Button><Button onClick={close}>Cancel</Button></div>
        </form>
      )}
      <Said {...said} />
      {!open && !said.ok && <p className="cr-dec-note">You sign in with {(methods?.length ? methods : ['credential']).map((m) => PROVIDER[m] ?? m).join(' or ')}.</p>}
    </Plate>
  );
}

function TwoFactor({ on, hasPassword, onChange }: { on: boolean; hasPassword: boolean; onChange: (on: boolean) => void }) {
  const [asking, setAsking] = useState(false);
  const [password, setPassword] = useState('');
  const [setup, setSetup] = useState<TwoFactorSetup | null>(null);
  const [kept, setKept] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ ok?: string; error?: string }>({});
  const reset = () => { setAsking(false); setPassword(''); setSetup(null); setKept(false); setCode(''); };
  const step = async <R extends { ok: boolean }>(work: () => Promise<R>): Promise<R> => { setBusy(true); setSaid({}); try { return await work(); } finally { setBusy(false); } };
  const start = async (e: FormEvent) => {
    e.preventDefault();
    if (on) {
      const r = await step(() => disableTwoFactor(password));
      if (!r.ok) return setSaid({ error: r.error });
      reset();
      onChange(false);
      return setSaid({ ok: 'Turned off.' });
    }
    const r = await step(() => enableTwoFactor(password));
    if (!r.ok) return setSaid({ error: r.error });
    setPassword('');
    setSetup(r.setup);
  };
  const confirm = async (e: FormEvent) => {
    e.preventDefault();
    const r = await step(() => verifyTotp(code.trim()));
    if (!r.ok) return setSaid({ error: r.error });
    reset();
    onChange(true);
    setSaid({ ok: 'Turned on. Your next sign-in asks for a code.' });
  };
  const secret = setup ? new URL(setup.totpURI).searchParams.get('secret') ?? setup.totpURI : '';
  return (
    <Plate title="Code at sign-in" tools={<Chip size="sm" kind={on ? 'ok' : 'neutral'}>{on ? 'On' : 'Off'}</Chip>} data-testid="account-two-factor">
      {!setup && <p className="cr-dec-note">{on ? 'Each sign-in asks for a code from your authenticator app.' : 'With this on, a password alone does not open your account. You also need a code from an app on your phone. It is never a text message.'}</p>}
      {!setup && !hasPassword && !on && <p className="cr-dec-note">This needs an account with a password. You sign in through another service, so turn on its two-step sign-in there.</p>}
      {!setup && !asking && (hasPassword || on) && <Button onClick={() => { setAsking(true); setSaid({}); }}>{on ? 'Turn off' : 'Turn on'}</Button>}
      {!setup && asking && (
        <form className="cr-acc-form" onSubmit={(e) => void start(e)}>
          <label htmlFor="acc-2fa-pw">Your password</label>
          <Input id="acc-2fa-pw" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          <div className="cr-cv-actions"><Button type="submit" variant={on ? 'danger' : 'primary'} disabled={!password || busy}>{on ? 'Turn off' : 'Continue'}</Button><Button onClick={reset}>Cancel</Button></div>
        </form>
      )}
      {setup && (
        <form className="cr-acc-form" onSubmit={(e) => void confirm(e)}>
          <h3>1. Add this key to your authenticator app</h3>
          <div className="cr-set-cmd"><code>{secret}</code><CopyPrompt text={secret} label="Copy" variant="secondary" /></div>
          {setup.backupCodes.length > 0 && (
            <>
              <h3>2. Save these recovery codes</h3>
              <p className="cr-dec-note">We show them only now. Each one opens the account one time if you lose your phone.</p>
              <ul className="cr-acc-codes">{setup.backupCodes.map((c) => <li key={c}><code>{c}</code></li>)}</ul>
              <CopyPrompt text={setup.backupCodes.join('\n')} label="Copy the codes" variant="secondary" />
              <label className="cr-set-agree"><input type="checkbox" checked={kept} onChange={(e) => setKept(e.target.checked)} /> I saved the codes</label>
            </>
          )}
          <h3><label htmlFor="acc-2fa-code">{setup.backupCodes.length > 0 ? '3' : '2'}. Type the code that the app shows</label></h3>
          <Input id="acc-2fa-code" inputMode="numeric" autoComplete="one-time-code" placeholder="123456" value={code} onChange={(e) => setCode(e.target.value)} />
          <div className="cr-cv-actions"><Button type="submit" variant="primary" disabled={busy || code.trim().length < 6 || (setup.backupCodes.length > 0 && !kept)}>Turn on</Button><Button onClick={reset}>Cancel</Button></div>
        </form>
      )}
      <Said {...said} />
    </Plate>
  );
}

function Meter({ name, used, limit }: { name: string; used: number; limit: number | null }) {
  return (
    <li className="cr-row"><b>{name}</b><em>{formatMB(used)}{limit !== null && ` of ${formatMB(limit)}`}</em>
      {limit !== null && <u><i style={{ width: `${Math.min(100, (used / limit) * 100)}%` }} /></u>}
    </li>
  );
}

function Plan({ ent, error, open, onPlans }: { ent: Entitlement | null; error: string; open: boolean; onPlans: () => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  if (!ent) return <Plate title="Plan">{error ? <p role="alert" className="cr-work-error">{error}</p> : <p role="status" className="cr-cv-quiet">Loading…</p>}</Plate>;
  if (!ent.billingEnabled) return <Plate title="Plan"><p className="cr-dec-note">This server has no plans. Every feature is available.</p></Plate>;
  const free = freePlanFacts(ent.freePlan);
  const isFree = ent.entitled === false;
  const manage = () => {
    setBusy(true);
    openBillingPortal().then((u) => window.location.assign(u)).catch((e) => { setBusy(false); setFailed(words(e, 'The payment page did not open.')); });
  };
  return (
    <Plate title="Plan" tools={<Chip kind="brand">{planName(ent)}</Chip>} data-testid="account-plan">
      {ent.status === 'past_due' && <p className="cr-work-error">Your last payment did not go through. Change your payment method to keep the plan.</p>}
      <ul className="cr-rows">
        {ent.onTrial && !isFree && ent.currentPeriodEnd && <Fact name="Trial ends">{day(ent.currentPeriodEnd)}, {daysLeft(ent.trialDaysLeft)}</Fact>}
        {!ent.onTrial && !isFree && ent.currentPeriodEnd && <Fact name={ent.status === 'canceled' ? 'Ends' : 'Next payment'}>{day(ent.currentPeriodEnd)}</Fact>}
        {isFree && <Fact name="Computers">{free.machines}</Fact>}
        {isFree && <Fact name="Search">The last {plural(free.searchDays, 'day')}</Fact>}
        {ent.usage && ent.limits && <Meter name="Synced this month" used={ent.usage.monthBytes} limit={ent.limits.syncBytesPerMonth} />}
        {ent.usage && ent.limits && <Meter name="Stored" used={ent.usage.storedBytes} limit={ent.limits.syncStorageBytes} />}
      </ul>
      {ent.onTrial && !isFree && <p className="cr-dec-note">No card is needed. After the trial you are on the Free plan: {plural(free.machines, 'computer')}, and search in the last {plural(free.searchDays, 'day')}. {FREE_PLAN_KEEPS}</p>}
      {isFree && <p className="cr-dec-note">Free has no end date. {FREE_PLAN_KEEPS}</p>}
      <div className="cr-cv-actions cr-acc-actions">
        {!open && (isFree || ent.onTrial || !ent.hasSubscription) && <Button variant={isFree || ent.onTrial ? 'primary' : 'secondary'} onClick={onPlans} data-testid="see-plans">See plans</Button>}
        {ent.hasSubscription && <Button disabled={busy} onClick={manage}>{busy ? 'Opening…' : 'Payment and invoices'}</Button>}
      </div>
      <Said error={failed} />
    </Plate>
  );
}

function Computers({ onOpen }: { onOpen: () => void }) {
  const [sum, setSum] = useState<{ devices: number; needsAttention: number } | null>(null);
  useEffect(() => { getFleetHealth().then((r) => setSum(r.summary)).catch(() => { /* the page of the computers shows the fault */ }); }, []);
  return (
    <Plate title="Computers" tools={<Button size="sm" onClick={onOpen}>{sum?.devices === 0 ? 'Connect one' : 'Open'}</Button>} data-testid="account-computers">
      <p className="cr-dec-note">{!sum ? 'The computers that send conversations to this account.' : sum.devices === 0 ? 'No computer is connected.' : `${plural(sum.devices, 'computer')} connected.${sum.needsAttention > 0 ? ` ${sum.needsAttention} with a problem.` : ''}`}</p>
    </Plate>
  );
}

function Data({ subscribed }: { subscribed: boolean }) {
  return (
    <Plate title="Your data" data-testid="account-data">
      <p className="cr-dec-note">One file with everything that the server holds for you. This works on every plan.</p>
      <a className="cr-btn" data-variant="secondary" data-size="md" href={dataExportUrl()} download>Export everything</a>
      <Erase title="Delete all conversations" phrase={DELETE_ALL_PHRASE} label="Delete them" note="This deletes every conversation of every computer from the server. You cannot undo it. The files on your computers stay."
        run={async (typed) => { const r = await deleteAllData(typed); return `${plural(r.deleted, 'conversation')} deleted.`; }} />
      <Erase title="Delete the account" phrase={DELETE_ACCOUNT_PHRASE} label="Delete the account" note={subscribed ? 'Cancel your subscription first, under "Payment and invoices".' : 'This deletes the account, its workspace and all its data. You cannot undo it.'} blocked={subscribed}
        run={async (typed) => { await deleteAccount(typed); logout(); return 'Your account is deleted.'; }} />
    </Plate>
  );
}

/** A delete with no way back: the person types the words first. */
function Erase({ title, phrase, label, note, blocked, run }: { title: string; phrase: string; label: string; note: string; blocked?: boolean; run: (typed: string) => Promise<string> }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ ok?: string; error?: string }>({});
  const id = `erase-${phrase.replace(/ /g, '-')}`;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setSaid({});
    try { setSaid({ ok: await run(typed) }); setOpen(false); setTyped(''); } catch (err) { setSaid({ error: words(err, 'Nothing was deleted.') }); } finally { setBusy(false); }
  };
  return (
    <div className="cr-acc-erase">
      <button type="button" className="cr-acc-more" aria-expanded={open} onClick={() => { setOpen(!open); setSaid({}); }}>{title}</button>
      {open && (
        <form className="cr-set-warn cr-acc-form" onSubmit={(e) => void submit(e)}>
          <p>{note}</p>
          {!blocked && <><label htmlFor={id}>Type <b>{phrase}</b></label><Input id={id} autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} /></>}
          <div className="cr-cv-actions">{!blocked && <Button type="submit" variant="danger" disabled={busy || typed.trim().toLowerCase() !== phrase}>{busy ? 'Deleting…' : label}</Button>}<Button onClick={() => { setOpen(false); setTyped(''); }}>Cancel</Button></div>
        </form>
      )}
      <Said {...said} />
    </div>
  );
}
