// The callers of the check `request-budget`: the sessions that seed.mjs writes, and the credentials of each one.
import { createHmac } from 'node:crypto';

/** The token of the session of a person. */
export const sessionToken = (userId) => `session-of-${userId}`;

/** The session cookie of a person, signed as better-auth signs it. */
export function sessionCookie(userId, secret) {
  const token = sessionToken(userId);
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${createHmac('sha256', secret).update(token).digest('base64')}`)}`;
}

/** The token of a device of the tenant. The CLI sends it. */
export const deviceToken = (n) => `ct_${String(n).padStart(48, '0')}`;
