// The plan bar: an address to confirm, the last days of the trial, or the Free plan.
// The plan chip in the top bar shows the days before that.
import { useEffect, useState } from 'react';
import { freePlanFacts } from '@chat-recall/engine/core/free-plan.js';
import { getEntitlement, type Entitlement } from '../services/api';
import { Button, IconButton } from './primitives';
import { plural } from './WorkParts';

/** The Free bar returns the next day. */
const FREE_KEY = 'cr-freebanner-dismissed-day';
const LAST_DAYS = 3;
const today = () => new Date().toLocaleDateString('en-CA');
const hiddenToday = () => { try { return localStorage.getItem(FREE_KEY) === today(); } catch { return false; } };

export default function TrialBanner({ onSubscribe }: { onSubscribe: () => void }) {
  const [ent, setEnt] = useState<Entitlement | null>(null);
  const [hidden, setHidden] = useState(hiddenToday);
  useEffect(() => { getEntitlement().then(setEnt).catch(() => { /* no bar without an answer */ }); }, []);
  if (!ent?.billingEnabled) return null;

  const free = freePlanFacts(ent.freePlan);
  const limits = `${plural(free.machines, 'computer')}, and search in the last ${plural(free.searchDays, 'day')}`;

  if (ent.entitled !== false) {
    const days = ent.trialDaysLeft ?? 0;
    if (!ent.onTrial || days > LAST_DAYS) return null;
    return (
      <div className="cr-bar" data-tone="warn" role="status" data-testid="trial-banner">
        <span><strong>{days <= 0 ? 'Your trial ends today.' : `Your trial ends in ${plural(days, 'day')}.`}</strong> Then you are on the Free plan: {limits}. Nothing is deleted.</span>
        <Button variant="primary" size="sm" onClick={onSubscribe}>See plans</Button>
      </div>
    );
  }
  // No plan at all: the address is not confirmed, so the server refuses each sync.
  if (ent.status === 'none') {
    return (
      <div className="cr-bar" data-tone="warn" role="status" data-testid="confirm-email-nudge">
        <span><strong>Confirm your email.</strong> Your trial and the sync start when you type the code from our email.</span>
      </div>
    );
  }
  if (hidden) return null;
  const hide = () => {
    try { localStorage.setItem(FREE_KEY, today()); } catch { /* it returns on the next load */ }
    setHidden(true);
  };
  return (
    <div className="cr-bar" role="status" data-testid="free-plan-banner">
      <span><strong>You are on the Free plan:</strong> {limits}. Older conversations are kept, and Solo makes them searchable.</span>
      <Button variant="primary" size="sm" onClick={onSubscribe}>See plans</Button>
      <IconButton icon="x" size={32} onClick={hide} aria-label="Hide until tomorrow" title="Hide until tomorrow" />
    </div>
  );
}
