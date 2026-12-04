/**
 * `GET /demo` opens the demo session.
 *
 * The line that matters is the cookie. A redirect without `set-cookie` sends the
 * visitor to the app as an anonymous user, which looks like a working demo only
 * until the first read answers 401; a redirect WITH the cookie from a server
 * that has no demo account hands out a session nobody can revoke. Both are
 * asserted here, and the 404 when `DEMO_EMAIL` is unset is asserted with the
 * same care, because that is the state of every deployment that is not the
 * hosted demo.
 *
 * The auth call itself needs a database and a secret, so this test drives the
 * route through the same `signIn` seam the route uses in production: the route
 * must forward every `set-cookie` the auth response carries, whatever its count.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createDemoRedirect, setCookiesOf, DEMO_LANDING } from './demo.js';

const DEMO = 'demo@chatrecall.dev';
let prevDemoEmail: string | undefined;
let events: Array<{ event: string; props: any }> = [];

beforeEach(() => {
  prevDemoEmail = process.env.DEMO_EMAIL;
  process.env.DEMO_EMAIL = DEMO;
});

afterEach(() => {
  if (prevDemoEmail === undefined) delete process.env.DEMO_EMAIL;
  else process.env.DEMO_EMAIL = prevDemoEmail;
  events = [];
});

/** An auth response with the given number of set-cookie headers. */
function authResponse(cookies: string[], status = 200): Response {
  const headers = new Headers({ 'content-type': 'application/json' });
  for (const c of cookies) headers.append('set-cookie', c);
  return new Response(JSON.stringify({ ok: true }), { status, headers });
}

function app(signIn: Parameters<typeof createDemoRedirect>[0]): express.Express {
  const a = express();
  a.get('/demo', createDemoRedirect(signIn));
  return a;
}

const DEMO_COOKIE =
  'better-auth.session_token=abc.def; Path=/; HttpOnly; SameSite=Lax; Max-Age=7200';

describe('GET /demo', () => {
  test('with a demo account it answers 302 and forwards the session cookie', async () => {
    const res = await request(app(async () => authResponse([DEMO_COOKIE]))).get('/demo').redirects(0);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(DEMO_LANDING);
    const cookies = res.headers['set-cookie'] as unknown as string[];
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toContain('better-auth.session_token=');
    expect(cookies[0]).toContain('HttpOnly');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  test('every cookie of the auth response is forwarded, not only the first', async () => {
    const res = await request(app(async () =>
      authResponse([DEMO_COOKIE, 'better-auth.other=1; Path=/; HttpOnly']),
    )).get('/demo').redirects(0);
    const cookies = res.headers['set-cookie'] as unknown as string[];
    expect(cookies).toHaveLength(2);
    expect(cookies.join(';')).toContain('better-auth.other=');
  });

  test('with DEMO_EMAIL unset it answers 404 and sets no cookie', async () => {
    delete process.env.DEMO_EMAIL;
    let called = 0;
    const res = await request(app(async () => { called++; return authResponse([DEMO_COOKIE]); }))
      .get('/demo')
      .redirects(0);
    expect(res.status).toBe(404);
    expect(called).toBe(0);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  test('when the auth call finds no account it answers 404, not a bare redirect', async () => {
    const res = await request(app(async () => authResponse([], 404))).get('/demo').redirects(0);
    expect(res.status).toBe(404);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  test('a 200 auth answer with no cookie is a 404 too: a session cannot be empty', async () => {
    const res = await request(app(async () => authResponse([]))).get('/demo').redirects(0);
    expect(res.status).toBe(404);
  });

  test('a failed auth call does not leave a 500 in front of the visitor', async () => {
    const res = await request(app(async () => authResponse([], 500))).get('/demo').redirects(0);
    expect(res.status).toBe(404);
  });
});

describe('setCookiesOf', () => {
  test('reads the modern getSetCookie list', () => {
    expect(setCookiesOf(authResponse(['a=1', 'b=2']))).toEqual(['a=1', 'b=2']);
  });

  test('falls back to the single header', () => {
    const r = authResponse([]);
    (r.headers as any).getSetCookie = undefined;
    (r.headers as any).get = () => 'a=1';
    expect(setCookiesOf(r)).toEqual(['a=1']);
  });

  test('an absent header is an empty list', () => {
    const r = authResponse([]);
    (r.headers as any).getSetCookie = undefined;
    (r.headers as any).get = () => null;
    expect(setCookiesOf(r)).toEqual([]);
  });
});
