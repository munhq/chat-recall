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
 * Sign in with a password, and wait when the server says it is going too fast.
 *
 * The hosted auth counts sign-ins per address in a 15-minute window
 * (`RATE_LIMIT_AUTH_MAX`, default 30) and answers 429 with `Retry-After`.
 * A check script that runs a few times crosses that bound, so a 429 here is a
 * pause of the stated length, not a failure.
 *
 * @param {string} server
 * @param {string} email
 * @param {string} password
 * The body carries a short bearer `token`. The browser needs a different
 * value: better-auth signs the cookie (`<token>.<hmac>`) and sends it as
 * `set-cookie`. The two are not interchangeable — a browser given the bearer
 * value reads no session and shows the sign-in form again — so this returns
 * both.
 *
 * @param {{attempts?: number, log?: (line: string) => void}} [opts]
 * @returns {Promise<{token: string, cookie: string, user?: unknown}>}
 */
export async function signInWithRetry(server, email, password, opts = {}) {
  const attempts = opts.attempts ?? 4;
  const log = opts.log ?? (() => {});
  let last = '';
  for (let i = 0; i < attempts; i++) {
    // The hosted auth answers 403 MISSING_OR_NULL_ORIGIN to a request with no
    // Origin header. A script has no page origin, so it sends the server as its
    // own origin, which is the one the deployment trusts.
    const res = await fetch(`${server}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: server },
      body: JSON.stringify({ email, password }),
    });
    const body = await res.json().catch(() => null);
    if (res.ok && body?.token) {
      const cookie = sessionCookie(res);
      if (!cookie) throw new Error(`sign-in as ${email} answered no session cookie`);
      return { ...body, cookie };
    }
    last = `${res.status}: ${JSON.stringify(body)}`;
    if (res.status !== 429) break;
    const after = Number(res.headers.get('retry-after'));
    const waitMs = Number.isFinite(after) && after > 0 ? after * 1000 : 30_000 * (i + 1);
    log(`sign-in as ${email} is rate limited; waiting ${Math.round(waitMs / 1000)} s`);
    await new Promise((r) => setTimeout(r, waitMs));
  }
  throw new Error(`sign-in as ${email} answered ${last}`);
}

/**
 * The signed session cookie of a sign-in response, as it stands in `set-cookie`.
 *
 * @param {Response} res
 * @returns {string} the cookie value, or '' when the response set none
 */
function sessionCookie(res) {
  const lines = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie') || ''];
  for (const line of lines) {
    const m = /(?:^|[,\s])(?:__Secure-)?better-auth\.session_token=([^;]+)/.exec(line);
    if (m) return m[1];
  }
  return '';
}

/**
 * @param {{server: string, adminKey?: string, email?: string, password?: string, token?: string, log?: (line: string) => void}} opts
 * @returns {Promise<{headers: Record<string, string>, kind: 'key'|'session', note: string}>}
 */
export async function operatorSession({ server, adminKey, email, password, token, log }) {
  const key = (adminKey || '').trim();
  if (key) {
    return { headers: { 'x-admin-key': key }, kind: 'key', note: 'admin key (self-host door)' };
  }
  if (token) {
    return { headers: { authorization: `Bearer ${token}` }, kind: 'session', note: 'operator session from OPERATOR_TOKEN' };
  }
  if (!email || !password) {
    throw new Error('give ADMIN_KEY, or OPERATOR_EMAIL and OPERATOR_PASSWORD for the hosted door');
  }
  const body = await signInWithRetry(server, email, password, { log });
  return {
    headers: { authorization: `Bearer ${body.token}` },
    kind: 'session',
    note: `operator session of ${email}`,
    cookie: body.cookie,
  };
}
