// What the buyer of a self-hosted plan sees after the payment: the serial, and where it goes.
import { useEffect, useState } from 'react';
import { getLicenceForSession, resendLicenceSerial, type LicenceDelivery as Delivery } from '../services/api';
import { Command } from './ConnectMachine';
import { CopyPrompt, plural } from './WorkParts';
import { Plate } from './primitives';

/** The confirmation of the payment can arrive after the person does. */
const TRIES = 10;
const GAP_MS = 3000;

export default function LicenceDeliveryPanel({ sessionId }: { sessionId: string }) {
  const [lic, setLic] = useState<Delivery | null>(null);
  const [phase, setPhase] = useState<'wait' | 'late' | 'ready' | 'none' | 'error'>('wait');
  const [said, setSaid] = useState<{ ok?: string; error?: string }>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    let tries = 0;
    const look = async () => {
      try {
        const r = await getLicenceForSession(sessionId);
        if (!live) return;
        if (r.pending) {
          tries += 1;
          if (tries >= TRIES) setPhase('late');
          else timer = window.setTimeout(() => void look(), GAP_MS);
          return;
        }
        setLic(r);
        setPhase(r.serial ? 'ready' : 'none');
      } catch (e) {
        if (!live) return;
        const text = e instanceof Error ? e.message : '';
        // The purchase of a hosted plan has no licence.
        setPhase(/no licence/i.test(text) ? 'none' : 'error');
      }
    };
    void look();
    return () => { live = false; window.clearTimeout(timer); };
  }, [sessionId]);

  const resend = async () => {
    setBusy(true);
    try {
      setSaid({ ok: `We sent it again to ${(await resendLicenceSerial(sessionId)).email}.` });
    } catch (e) {
      setSaid({ error: e instanceof Error ? e.message : 'The email was not sent.' });
    }
    setBusy(false);
  };

  if (phase === 'none') return null;
  if (phase === 'ready' && lic?.serial) {
    return (
      <Plate title="Your licence" caption={`For your own server${lic.seats ? `, ${plural(lic.seats, 'person', 'people')}` : ''}.`} data-testid="licence-delivery">
        <div className="cr-lic-serial"><code>{lic.serial}</code><CopyPrompt text={lic.serial} label="Copy" /></div>
        <ol className="cr-steps">
          <li><b>Add it to the environment of your server</b><Command text={`CHAT_RECALL_LICENCE=${lic.serial}`} /></li>
          <li><b>Start the server again</b><Command text="docker compose up -d" /></li>
        </ol>
        <p className="cr-dec-note">
          {lic.email ? <>We also sent it to {lic.email}. <button type="button" className="cr-link" disabled={busy} onClick={() => void resend()}>{busy ? 'Wait…' : 'Send it again'}</button></> : 'We have no email address for this purchase. Keep the serial in a safe place.'}
        </p>
        {said.ok && <p role="status" className="cr-set-done">{said.ok}</p>}
        {said.error && <p role="alert" className="cr-work-error">{said.error}</p>}
      </Plate>
    );
  }
  return (
    <Plate title="Your licence" data-testid="licence-delivery">
      {phase === 'error'
        ? <p role="alert" className="cr-work-error">We could not find the serial. Your payment is safe, and we also send the serial by email. If it does not arrive, write to contact@chatrecall.dev with the date of the purchase.</p>
        : <p className="cr-dec-note" role="status">{phase === 'late' ? 'The payment is not confirmed yet. We send the serial by email when it is.' : 'The payment went through. Your serial appears here in a few seconds.'}</p>}
    </Plate>
  );
}
