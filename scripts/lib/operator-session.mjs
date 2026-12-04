/**
 * The headers that prove an operator, for a script that talks to a live server.
 *
 * The admin door has two shapes, and a script must not guess which one the
 * server has:
 *
 *   1. Self-host: the `ADMIN_KEY` header (`x-admin-key`). The key is an env
 *      value of the box, and every admin route reads it.
 *   2. Hosted (better-auth): the key header is never read. The operator is a
 *      signed-in user whose email is on `ADMIN_EMAILS`, and every admin route
 *      takes the session token as `authorization: Bearer <token>`.
 *
 * This module turns operator credentials into that header set once, so a
 * caller sends `operatorHeaders()` on every admin call and does not care
 * which shape the server uses.
 */

/**
 * @param {{server: string, adminKey?: string, email?: string, password?: string}} opts
 * @returns {Promise<{headers: Record<string, string>, kind: 'key'|'session', note: string}>}
 */
export async function operatorSession({ server, adminKey, email, password }) {
  const key = (adminKey || '').trim();
  if (key) {
    return { headers: { 'x-admin-key': key }, kind: 'key', note: 'admin key (self-host door)' };
  }
  if (!email || !password) {
    throw new Error('give ADMIN_KEY, or OPERATOR_EMAIL and OPERATOR_PASSWORD for the hosted door');
  }
  // The hosted auth answers 403 MISSING_OR_NULL_ORIGIN to a request with no
  // Origin header. A script has no page origin, so it sends the server as its
  // own origin, which is the one the deployment trusts.
  const res = await fetch(`${server}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: server },
    body: JSON.stringify({ email, password }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.token) {
    throw new Error(`sign-in as ${email} answered ${res.status}: ${JSON.stringify(body)}`);
  }
  return {
    headers: { authorization: `Bearer ${body.token}` },
    kind: 'session',
    note: `operator session of ${email}`,
  };
}
