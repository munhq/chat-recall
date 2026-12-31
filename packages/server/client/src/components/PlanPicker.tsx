// The plans that this server sells. The amounts come from Stripe through
// GET /api/billing/plans; this file holds no price.
import { useEffect, useMemo, useState } from 'react';
import { createTeam, getMe, getPlans, startCheckout, type CataloguePlan } from '../services/api';
import { formatMoney, seatTotal, yearlySaving } from '../utils/money';
import { planFamily, planLabel, plansToShow } from '../utils/plan-words';
import { Button, SegmentedControl } from './primitives';

type Interval = 'month' | 'year';

/** Send the browser to the payment page. A person with no workspace gets one first. */
async function buy(p: CataloguePlan, seats?: number): Promise<void> {
  const url = await startCheckout({ plan: p.key, seats }).catch(async (e: unknown) => {
    if (!/no team/i.test(e instanceof Error ? e.message : '')) throw e;
    const me = await getMe();
    await createTeam(me.user.email?.split('@')[0]?.replace(/[^a-z0-9]/gi, '') || 'workspace');
    return startCheckout({ plan: p.key, seats });
  });
  window.location.assign(url);
}

export default function PlanPicker({ onTrial }: { onTrial?: boolean }) {
  const [plans, setPlans] = useState<CataloguePlan[] | null>(null);
  const [interval, setPeriod] = useState<Interval>('year');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    getPlans().then((c) => {
      const list = c.configured ? c.plans : [];
      setPlans(list);
      if (!list.some((p) => p.selfServe && p.interval === 'year')) setPeriod('month');
    }).catch(() => setError('The plans did not load. Reload the page.'));
  }, []);
  const { hosted, selfHosted } = useMemo(() => plansToShow(plans ?? [], interval), [plans, interval]);
  const both = !!plans && (['month', 'year'] as const).every((i) => plans.some((p) => p.selfServe && p.interval === i));

  const choose = (p: CataloguePlan, seats?: number) => {
    setBusy(p.key);
    setError('');
    buy(p, seats).catch((e) => { setBusy(''); setError(e instanceof Error ? e.message : 'The payment page did not open.'); });
  };
  const card = (p: CataloguePlan) => <Plan key={p.key} plan={p} monthly={plans?.find((o) => o.interval === 'month' && planFamily(o) === planFamily(p))} busy={busy} onChoose={(seats) => choose(p, seats)} />;

  if (error && !plans) return <p role="alert" className="cr-work-error">{error}</p>;
  if (!plans) return <p role="status" className="cr-cv-quiet">Loading the plans…</p>;
  if (!plans.length) return <p className="cr-cv-quiet">This server sells no plans.</p>;
  return (
    <div className="cr-plans" data-testid="plans">
      {both && <SegmentedControl label="Pay" value={interval} onChange={(v) => setPeriod(v as Interval)} options={[{ value: 'year', label: 'Yearly' }, { value: 'month', label: 'Monthly' }]} />}
      {error && <p role="alert" className="cr-work-error">{error}</p>}
      <div className="cr-plans-grid">{hosted.map(card)}</div>
      {selfHosted.length > 0 && <><h3>On your own server</h3><div className="cr-plans-grid">{selfHosted.map(card)}</div></>}
      {onTrial && <p className="cr-dec-note">Your trial keeps its end date. The first payment is on that day.</p>}
    </div>
  );
}

function Plan({ plan, monthly, busy, onChoose }: { plan: CataloguePlan; monthly?: CataloguePlan; busy: string; onChoose: (seats?: number) => void }) {
  const least = Math.max(1, plan.minSeats ?? 1);
  const most = plan.maxSeats ?? Infinity;
  const [seats, setSeats] = useState(least);
  const perSeat = plan.seats === 'per_seat';
  const per = plan.interval === 'year' ? 'year' : 'month';
  const saving = plan.interval === 'year' ? yearlySaving(monthly?.amount, plan.amount) : null;
  const set = (n: number) => setSeats(Math.min(most, Math.max(least, n)));
  const name = planLabel(plan.label);
  return (
    <section className="cr-plan">
      <h4>{name}</h4>
      {plan.selfServe ? (
        <>
          <p className="cr-plan-price"><b>{formatMoney(plan.amount, plan.currency)}</b> {perSeat ? `for each person, each ${per}` : `each ${per}`}</p>
          {saving !== null && <p className="cr-plan-save">{formatMoney(saving, plan.currency)} less than 12 single months{perSeat ? ', for each person' : ''}</p>}
          {perSeat && (
            <>
              <div className="cr-plan-seats">
                <label htmlFor={`seats-${plan.key}`}>People</label>
                <button type="button" onClick={() => set(seats - 1)} disabled={seats <= least} aria-label="One person less">−</button>
                <input id={`seats-${plan.key}`} inputMode="numeric" value={seats} onChange={(e) => set(Number(e.target.value.replace(/\D/g, '')) || least)} />
                <button type="button" onClick={() => set(seats + 1)} disabled={seats >= most} aria-label="One person more">+</button>
              </div>
              <p className="cr-plan-total" aria-live="polite">Total: <b>{formatMoney(seatTotal(plan.amount, seats), plan.currency)}</b> each {per}</p>
            </>
          )}
          <Button variant="primary" disabled={busy !== ''} onClick={() => onChoose(perSeat ? seats : undefined)}>{busy === plan.key ? 'Opening the payment page…' : `Choose ${name}`}</Button>
        </>
      ) : (
        <>
          <p>We agree the price and the terms with you.</p>
          {plan.contact && <a className="cr-btn" data-variant="secondary" data-size="md" href={`mailto:${plan.contact}`}>Contact us</a>}
        </>
      )}
    </section>
  );
}
