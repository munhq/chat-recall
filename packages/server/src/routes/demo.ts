/**
 * `GET /demo` — the way into the demo session.
 *
 * The visitor clicks a link, this route asks the auth instance for a demo
 * session, forwards every `set-cookie` the instance returns and redirects to
 * the app. The app then loads as that session, so the demo is the real product
 * over real seeded data rather than a screenshot.
 *
 * 404 when `DEMO_EMAIL` is unset: a server without a demo account must not
 * advertise a door it cannot open. The auth endpoint behind this route answers
 * 404 for the same reason.
 */
import type { Request, Response as ExpressResponse } from 'express';
import { firstTouchFromCookieHeader } from '@chat-recall/engine/core/attribution.js';
import { growth } from '../util/growth.js';
import { demoEmail } from '../auth/demo.js';

/** Where the visitor lands after the session is set. */
export const DEMO_LANDING = '/?view=home';

/** The auth call: null when the demo is off. */
export type DemoSignIn = (headers: Record<string, string | string[] | undefined>) => Promise<Response | null>;

async function numericSignIn(headers: Record<string, string | string[] | undefined>): Promise<Response | null> {
  // Lazy, so server.ts can mount this route before loadAuthKit() runs.
  const { demoSignInResponse } = await import('../auth/better-auth.js');
  return demoSignInResponse(headers);
}

/** The `set-cookie` values of an auth response, in the modern and the old shape. */
export function setCookiesOf(res: Response): string[] {
  const anyRes = res as unknown as { headers: { getSetCookie?: () => string[]; get: (k: string) => string | null } };
  if (typeof anyRes.headers.getSetCookie === 'function') return anyRes.headers.getSetCookie();
  const raw = anyRes.headers.get('set-cookie');
  return raw ? [raw] : [];
}

/** Build the route handler. `signIn` exists for the test. */
export function createDemoRedirect(signIn: DemoSignIn = numericSignIn) {
  return async function demoRedirect(req: Request, res: ExpressResponse): Promise<void> {
    if (!demoEmail()) { res.status(404).json({ error: 'not found' }); return; }
    res.setHeader('Cache-Control', 'no-store');
    const upstream = await signIn(req.headers);
    const cookies = upstream ? setCookiesOf(upstream) : [];
    if (!upstream || !upstream.ok || cookies.length === 0) {
      // The demo is configured but the account or the secret is not: answer as
      // if the door is not there, so the state is not discoverable.
      res.status(404).json({ error: 'not found' });
      return;
    }
    for (const c of cookies) res.append('set-cookie', c);
    // One event, no oncePerDay: every visit is a person who opened the demo.
    // The first-touch cookie carries the tracker's visitor id, so the funnel
    // joins this visit to the page view and the copy click that follow it.
    const { anonId } = firstTouchFromCookieHeader(req.headers.cookie ?? null);
    growth('funnel', { anonId, extra: { step: 'demo_opened' } });
    res.redirect(302, DEMO_LANDING);
  };
}

/** The route as server.ts mounts it. */
export const demoRedirect = createDemoRedirect();
