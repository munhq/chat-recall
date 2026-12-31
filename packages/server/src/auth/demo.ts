/**
 * The demo session.
 *
 * A visitor opens `/demo` and gets a real session for one seeded account, so
 * every read surface answers with real code instead of a fixture: the search
 * runs, the Overview fills, the counters count. The only thing that differs is
 * the write guard (middleware/demo-guard.ts), which refuses every write on the
 * demo user.
 *
 * `DEMO_EMAIL` names the account. Unset means the demo is off: `/demo` answers
 * 404 and the guard lets everything through. That is the default, so a normal
 * deployment never offers a session without a password.
 *
 * The user id is resolved once per process and cached. The email is the
 * configuration; the id is what every row in the database carries.
 */
import { createAuthEndpoint, APIError } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';

/** How long a demo session lives. Long enough for one visit, short enough that a shared link dies. */
export const DEMO_SESSION_TTL_SECONDS = 2 * 60 * 60;

/** The configured demo address, lowercased, or null when the demo is off. */
export function demoEmail(): string | null {
  const v = (process.env.DEMO_EMAIL || '').trim().toLowerCase();
  return v || null;
}

/**
 * The workspaces that a session shows. `DEMO_TENANT` names the one that holds
 * the sample, and the demo account can be a member of more: the app opens the
 * first of its list, and an empty one showed "Connect your first computer".
 */
export function visibleTeams<T extends { team_slug: string }>(email: string | null | undefined, teams: T[]): T[] {
  const slug = (process.env.DEMO_TENANT || '').trim();
  return slug && isDemoEmail(email) ? teams.filter((t) => t.team_slug === slug) : teams;
}

/** Is the demo configured on this server? */
export function demoEnabled(): boolean {
  return demoEmail() !== null;
}

let cached: { email: string; id: string | null } | null = null;

/**
 * The user id of the demo account, or null when the demo is off or the account
 * does not exist. Synchronous once the value is known; call `resolveDemoUserId`
 * first in a request path.
 */
export function demoUserId(): string | null {
  const email = demoEmail();
  if (!email) return null;
  return cached && cached.email === email ? cached.id : null;
}

/** Look the demo account up in the auth database. Null when the demo is off or the row is absent. */
export async function resolveDemoUserId(pool: { query: (sql: string, values?: unknown[]) => Promise<{ rows: Array<{ id: string }> }> }): Promise<string | null> {
  const email = demoEmail();
  if (!email) return null;
  if (cached && cached.email === email) return cached.id;
  const { rows } = await pool.query('SELECT id FROM "user" WHERE lower(email) = $1 LIMIT 1', [email]);
  cached = { email, id: rows[0]?.id ?? null };
  return cached.id;
}

/** TESTS ONLY: forget the cached id, so the next call reads the environment again. */
export function __resetDemoCache(): void {
  cached = null;
}

/** Is this user the demo account? Compares the id the session resolved. */
export function isDemoUser(sub: string | null | undefined): boolean {
  if (!sub) return false;
  const email = demoEmail();
  if (!email) return false;
  return demoUserId() === sub;
}

/** Is this address the demo account? The guard uses this, so it needs no extra query. */
export function isDemoEmail(email: string | null | undefined): boolean {
  const want = demoEmail();
  return !!want && (email || '').trim().toLowerCase() === want;
}

/**
 * The better-auth endpoint that starts a demo session.
 *
 * It lives in the auth instance rather than in an Express route, because only
 * the instance can mint a session and set the cookie in the shape the rest of
 * the auth reads. A GET, because the visitor arrives by clicking a link: the
 * page redirects here and the cookie comes back on the redirect.
 *
 * 404 when the demo is off, so a server without `DEMO_EMAIL` serves nothing.
 */
export const demoPlugin = () => ({
  id: 'chat-recall-demo',
  endpoints: {
    demoSignIn: createAuthEndpoint(
      '/demo/sign-in',
      { method: 'GET' },
      async (ctx) => {
        const email = demoEmail();
        if (!email) throw new APIError('NOT_FOUND', { message: 'demo is not enabled on this server' });
        const found = await ctx.context.internalAdapter.findUserByEmail(email);
        if (!found?.user) throw new APIError('NOT_FOUND', { message: 'the demo account does not exist' });
        const session = await ctx.context.internalAdapter.createSession(
          found.user.id,
          false,
          { expiresAt: new Date(Date.now() + DEMO_SESSION_TTL_SECONDS * 1000) },
          true,
        );
        if (!session) throw new APIError('INTERNAL_SERVER_ERROR', { message: 'could not start the demo session' });
        await setSessionCookie(ctx, { session, user: found.user }, false, { maxAge: DEMO_SESSION_TTL_SECONDS });
        return ctx.json({ ok: true, email });
      },
    ),
  },
});

