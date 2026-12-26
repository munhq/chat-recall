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
 *      takes the session token as `authorization: Bearer <token>`. When the
 *      server has Turnstile on the password sign-in, a script gets that session
 *      through the device flow of the CLI: it prints a link, and the operator
 *      approves it in a browser.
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
 * Does the password sign-in of this server ask for a Turnstile token?
 *
 * @param {string} server
 * @returns {Promise<boolean>}
 */
export async function passwordNeedsCaptcha(server) {
  const res = await fetch(`${server}/api/capabilities`, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`${server}/api/capabilities answered ${res.status}`);
  const body = await res.json();
  return typeof body?.turnstileSiteKey === 'string' && body.turnstileSiteKey !== '';
}

/** The public client id of the CLI, which the server pins for the device flow. */
const CLI_CLIENT_ID = 'chat-recall-cli';

/**
 * A session through the device flow (RFC 8628): print the link, wait for the
 * approval in a browser.
 *
 * @param {string} server
 * @param {(line: string) => void} log
 * @returns {Promise<string>} the session token
 */
export async function deviceSession(server, log) {
  const post = (path, body) => fetch(`${server}/api/auth${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: server },
    body: JSON.stringify(body),
  });
  const res = await post('/device/code', { client_id: CLI_CLIENT_ID });
  const start = await res.json().catch(() => null);
  if (!res.ok || !start?.device_code) throw new Error(`the device sign-in answered ${res.status}: ${JSON.stringify(start)}`);
  log(`sign in as an operator and approve the code ${start.user_code}: ${start.verification_uri_complete || start.verification_uri}`);
  const deadline = Date.now() + start.expires_in * 1000;
  // RFC 8628 has no push: the client asks at the interval that the server gives.
  let interval = (start.interval ?? 5) * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, interval));
    const answer = await post('/device/token', {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: start.device_code,
      client_id: CLI_CLIENT_ID,
    });
    const body = await answer.json().catch(() => null);
    if (answer.ok && body?.access_token) return body.access_token;
    if (body?.error === 'slow_down') interval += 5000;
    else if (body?.error !== 'authorization_pending') throw new Error(`the device sign-in answered ${answer.status}: ${JSON.stringify(body)}`);
  }
  throw new Error('nobody approved the device sign-in before the code expired');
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
  if (await passwordNeedsCaptcha(server)) {
    const session = await deviceSession(server, log ?? ((line) => console.log(line)));
    return { headers: { authorization: `Bearer ${session}` }, kind: 'session', note: 'operator session from the device sign-in' };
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
