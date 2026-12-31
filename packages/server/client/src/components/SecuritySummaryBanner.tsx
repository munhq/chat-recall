import { useEffect, useState } from 'react';
import { getSecretsSummary } from '../services/api';
import { Button, IconButton } from './primitives';

/** What the scan for leaked secrets found. It returns when the count of live secrets grows. */
const DISMISS_KEY = 'cr-secbanner-dismissed-verified';

export default function SecuritySummaryBanner({ onReview }: { onReview: () => void }) {
  const [s, setS] = useState<{ total: number; verified: number; distinct: number; sessions: number } | null>(null);

  useEffect(() => {
    getSecretsSummary()
      .then((r) => setS({ total: r.total, verified: r.verified, distinct: r.distinct, sessions: r.sessionsWithFindings }))
      .catch(() => {});
  }, []);

  if (!s || s.total === 0) return null;
  const dismissedAt = Number(localStorage.getItem(DISMISS_KEY) ?? '-1');
  // Show unless the user already dismissed at this (or a higher) live count.
  if (s.verified <= dismissedAt) return null;

  const live = s.verified > 0;
  const dismiss = () => { localStorage.setItem(DISMISS_KEY, String(s.verified)); setS(null); };

  return (
    <div className="cr-bar" data-tone={live ? 'err' : undefined} role="status">
      <span>
        {live ? (
          <><strong>{s.verified} secret{s.verified > 1 ? 's' : ''} in your conversations still work{s.verified > 1 ? '' : 's'}.</strong> Replace {s.verified > 1 ? 'them' : 'it'} now.</>
        ) : (
          <><strong>{s.distinct} possible secret{s.distinct > 1 ? 's' : ''}</strong> in {s.sessions} conversation{s.sessions > 1 ? 's' : ''}. None is confirmed to work.</>
        )}
      </span>
      <Button variant={live ? 'danger' : 'primary'} size="sm" onClick={onReview}>Review</Button>
      <IconButton icon="x" size={32} onClick={dismiss} aria-label="Dismiss" title="Dismiss" style={{ color: 'inherit' }} />
    </div>
  );
}
