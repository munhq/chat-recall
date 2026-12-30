/**
 * The write guard of the demo session.
 *
 * The demo visitor gets a real session, so every read surface answers with real
 * data. A write is the one thing a demo must not do: it would change the shared
 * demo account for the next visitor, and it would let an anonymous visitor use
 * this server as free storage.
 *
 * The rule is a list, not a guess:
 *
 *   - a read passes, except the two reads that hand out a credential or the
 *     whole history (`GET /api/teams/:slug/tokens`, `GET /api/data/export`);
 *   - a request with only a `ct_` bearer passes: that is a device token, and a
 *     demo session never holds one;
 *   - a request with no credential of a session passes, so the guard costs
 *     nothing for an anonymous visitor and a crawler. A session has two
 *     credentials: the cookie, and the same token as `Authorization: Bearer`;
 *   - a normal user passes;
 *   - a write by the demo session passes only on the allow list below;
 *   - every other write of the demo session is 403 with `demo: true`.
 *
 * The guard runs before the JSON parser and before every route, because it must
 * answer the 403 itself. `rl()` is report-only unless RATE_LIMIT_ENFORCE is set,
 * so it cannot be the thing that refuses this.
 */
import type { Request, Response, NextFunction } from 'express';
import { demoEnabled, isDemoEmail } from '../auth/demo.js';

/** The message the client shows, and the one the API returns. */
export const DEMO_WRITE_MESSAGE = 'This is the demo. Install chat-recall to use your own history.';

/**
 * Writes a demo visitor may make: the reads that are POSTs, the sign-out, and
 * the one counters call of the demo bar.
 */
export const DEMO_ALLOWED_WRITES: ReadonlySet<string> = new Set([
  '/api/search',
  '/api/memory/search',
  '/api/kg/query',
  '/api/conversations/outcome/badges',
  '/api/auth/sign-out',
  '/api/demo/event',
]);

/**
 * Reads a demo visitor may not make: a device token is a standing credential,
 * and the export is the whole history in one file.
 */
export const DEMO_DENIED_READS: readonly RegExp[] = [
  /^\/api\/teams\/[^/]+\/tokens\/?$/i,
  /^\/api\/data\/export\/?$/i,
];

/** The session cookie of the auth provider, plain or `__Secure-` prefixed. */
export function hasSessionCookie(cookie: string | undefined): boolean {
  return /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=/.test(cookie || '');
}

/**
 * Does the request carry something that can resolve to a user session? The auth
 * provider reads the session token from the cookie and from the bearer header.
 * With a `ct_` bearer and a cookie, the user routes fall back to the cookie.
 */
export function hasSessionCredential(headers: Request['headers']): boolean {
  if (hasSessionCookie(headers.cookie)) return true;
  const token = /^Bearer\s+(\S+)/i.exec(headers.authorization || '')?.[1];
  return !!token && !token.startsWith('ct_');
}

/** Normalize a request path: no trailing slash, always a leading one. */
export function guardPath(path: string): string {
  const p = (path || '/').split('?')[0].replace(/\/+$/, '');
  return p || '/';
}

/** Who a request is. The default reads the auth session; a test supplies its own. */
export type DemoIdentity = (req: Request) => Promise<{ sub: string; email: string | null } | null>;

async function sessionIdentity(req: Request): Promise<{ sub: string; email: string | null } | null> {
  // Imported lazily: middleware/auth.ts and the guard are loaded by server.ts
  // before the auth instance exists, and the better-auth module builds a pool
  // on first use.
  const { getSessionUser, mcpDemoIdentity } = await import('../auth/better-auth.js');
  const u = await getSessionUser(req.headers) ?? await mcpDemoIdentity(req.headers);
  return u ? { sub: u.sub, email: u.email } : null;
}

/**
 * Build the guard. `identity` exists for the test: the rule is what the test
 * pins, and the rule must not need a database to be read.
 */
export function createDemoGuard(identity: DemoIdentity = sessionIdentity) {
  return function demoGuard(req: Request, res: Response, next: NextFunction): void {
    // No demo account, no demo session. A server without the demo can have no
    // session provider to ask.
    if (!demoEnabled()) { next(); return; }
    const method = (req.method || 'GET').toUpperCase();
    const path = guardPath(req.path);
    const isRead = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';

    if (isRead) {
      if (!DEMO_DENIED_READS.some((re) => re.test(path))) { next(); return; }
    } else if (DEMO_ALLOWED_WRITES.has(path)) {
      next();
      return;
    }

    // No session credential, nothing to guard, and no query is paid for it. A
    // device token alone is not one: `tenantAuth` resolves it.
    if (!hasSessionCredential(req.headers)) { next(); return; }

    void (async () => {
      try {
        const user = await identity(req);
        if (!user || !isDemoEmail(user.email)) { next(); return; }
        res.status(403).json({ error: DEMO_WRITE_MESSAGE, demo: true });
      } catch {
        // Fail open: an auth lookup that fails must not block a normal user.
        next();
      }
    })();
  };
}

/** The guard as server.ts mounts it. */
export const demoGuard = createDemoGuard();
