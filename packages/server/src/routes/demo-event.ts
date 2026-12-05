/**
 * `POST /api/demo/event` — the one counter the demo bar needs.
 *
 * The demo bar offers "copy the install command". That click is the only
 * behaviour a demo visitor can show us, so it is the only event this server
 * accepts. The body is one fixed value, the route writes nothing else, and it
 * answers 204 so the client never waits on it.
 *
 * A demo visitor cannot write anywhere else (middleware/demo-guard.ts); this
 * path is on that guard's allow list because counting a click is not a write to
 * the tenant's history.
 */
import express from 'express';
import { firstTouchFromCookieHeader } from '@chat-recall/engine/core/attribution.js';
import { growth } from '../util/growth.js';

const router = express.Router();

/** The only accepted event. */
export const DEMO_EVENTS = ['install_copy'] as const;

router.post('/', express.json({ limit: '4kb' }), (req, res) => {
  const event = (req.body ?? {}).event;
  if (event !== 'install_copy') { res.status(400).json({ error: 'event must be install_copy' }); return; }
  growth('funnel', {
    anonId: firstTouchFromCookieHeader(req.headers.cookie ?? null).anonId,
    extra: { step: 'demo_install_copy' },
  });
  res.status(204).end();
});

export default router;
