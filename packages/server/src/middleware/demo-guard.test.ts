/**
 * The demo write guard decides what an anonymous visitor may do with a real
 * session on this server.
 *
 * Asserted rather than assumed because both failure directions are silent. One
 * path missing from the allow list and the demo visitor cannot search, so the
 * demo looks broken while the server is healthy. One write missing from the
 * DENY side and an anonymous visitor writes into the shared demo account, which
 * the next visitor then reads as their own history — no error, no counter, no
 * trace of who did it.
 *
 * The rule is pinned here as the rule, not through the database: the guard takes
 * an `identity` function, and every case below supplies the identity it needs.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import type { Request, Response } from 'express';
import {
  createDemoGuard,
  guardPath,
  hasSessionCookie,
  DEMO_ALLOWED_WRITES,
  DEMO_DENIED_READS,
  DEMO_WRITE_MESSAGE,
} from './demo-guard.js';

const DEMO = 'demo@chatrecall.dev';
let prevDemoEmail: string | undefined;

/** The address is the configuration of the guard, so the test sets it and restores it. */
beforeAll(() => {
  prevDemoEmail = process.env.DEMO_EMAIL;
  process.env.DEMO_EMAIL = DEMO;
});

afterAll(() => {
  if (prevDemoEmail === undefined) delete process.env.DEMO_EMAIL;
  else process.env.DEMO_EMAIL = prevDemoEmail;
});

const COOKIE = 'better-auth.session_token=abc.def.signature';
const SECURE_COOKIE = '__Secure-better-auth.session_token=abc.def.signature';

interface Reply {
  status?: number;
  body?: unknown;
  headers: Record<string, string>;
}

/** Minimal express Response: status/json/append are all the guard touches. */
function fakeRes(): { res: Response; reply: Reply } {
  const reply: Reply = { headers: {} };
  const res = {
    status(code: number) { reply.status = code; return res; },
    json(body: unknown) { reply.body = body; return res; },
    append(name: string, value: string) {
      reply.headers[name.toLowerCase()] = `${reply.headers[name.toLowerCase()] ?? ''}${value}`;
      return res;
    },
  } as unknown as Response;
  return { res, reply };
}

function fakeReq(over: { method?: string; path: string; cookie?: string; authorization?: string }): Request {
  return {
    method: over.method ?? 'GET',
    path: over.path,
    headers: {
      ...(over.cookie ? { cookie: over.cookie } : {}),
      ...(over.authorization ? { authorization: over.authorization } : {}),
    },
  } as unknown as Request;
}

/** Run the guard and report where the request went. */
async function run(
  identity: () => Promise<{ sub: string; email: string | null } | null>,
  req: Request,
): Promise<{ next: boolean; reply: Reply }> {
  const guard = createDemoGuard(identity);
  const { res, reply } = fakeRes();
  let called = false;
  guard(req, res, () => { called = true; });
  // The guard answers asynchronously only when it has a session to check.
  await new Promise((r) => setTimeout(r, 0));
  return { next: called, reply };
}

const demoIdentity = async () => ({ sub: 'user-demo', email: DEMO });
const normalIdentity = async () => ({ sub: 'user-normal', email: 'someone@example.com' });
const anonymous = async () => null;

describe('the shape of a request', () => {
  test('a path loses its query and its trailing slash, and keeps its leading one', () => {
    expect(guardPath('/api/tasks?x=1')).toBe('/api/tasks');
    expect(guardPath('/api/tasks/')).toBe('/api/tasks');
    expect(guardPath('')).toBe('/');
    expect(guardPath('/')).toBe('/');
  });

  test('the cookie test matches both cookie names better-auth uses', () => {
    expect(hasSessionCookie(COOKIE)).toBe(true);
    expect(hasSessionCookie(SECURE_COOKIE)).toBe(true);
    expect(hasSessionCookie('theme=dark; better-auth.session_token=x')).toBe(true);
    expect(hasSessionCookie('theme=dark')).toBe(false);
    expect(hasSessionCookie(undefined)).toBe(false);
  });
});

describe('a demo session', () => {
  test('reads pass, so the demo shows real data', async () => {
    for (const path of ['/api/me', '/api/search', '/api/kg/query', '/api/tasks', '/health']) {
      const r = await run(demoIdentity, fakeReq({ path, cookie: COOKIE }));
      expect(r.next, path).toBe(true);
      expect(r.reply.status, path).toBeUndefined();
    }
  });

  test('the two reads that hand out a credential or the whole history answer 403', async () => {
    expect(DEMO_DENIED_READS.length).toBe(2);
    for (const path of ['/api/teams/demo/tokens', '/api/data/export']) {
      const r = await run(demoIdentity, fakeReq({ path, cookie: COOKIE }));
      expect(r.next, path).toBe(false);
      expect(r.reply.status, path).toBe(403);
      expect(r.reply.body, path).toEqual({ error: DEMO_WRITE_MESSAGE, demo: true });
    }
  });

  test('every write outside the allow list answers 403 with demo: true', async () => {
    for (const path of [
      '/api/tasks',
      '/api/kg/add',
      '/api/auth/change-password',
      '/api/billing/checkout',
      '/api/sync',
      '/api/teams',
      '/api/data/delete',
    ]) {
      const r = await run(demoIdentity, fakeReq({ method: 'POST', path, cookie: COOKIE }));
      expect(r.next, path).toBe(false);
      expect(r.reply.status, path).toBe(403);
      expect(r.reply.body, path).toEqual({ error: DEMO_WRITE_MESSAGE, demo: true });
    }
  });

  test('each allow-listed write passes', async () => {
    expect([...DEMO_ALLOWED_WRITES].length).toBe(6);
    for (const path of DEMO_ALLOWED_WRITES) {
      const r = await run(demoIdentity, fakeReq({ method: 'POST', path, cookie: COOKIE }));
      expect(r.next, path).toBe(true);
    }
  });

  test('the secure cookie is guarded the same way', async () => {
    const r = await run(demoIdentity, fakeReq({ method: 'POST', path: '/api/tasks', cookie: SECURE_COOKIE }));
    expect(r.next).toBe(false);
    expect(r.reply.status).toBe(403);
  });

  test('the session token in the bearer header is guarded as the cookie is', async () => {
    for (const authorization of ['Bearer abc.signature', 'bearer abc']) {
      const r = await run(demoIdentity, fakeReq({ method: 'POST', path: '/api/account/alerts/test', authorization }));
      expect(r.next, authorization).toBe(false);
      expect(r.reply.status, authorization).toBe(403);
    }
  });

  test('a ct_ bearer beside the session cookie does not hide the session', async () => {
    const r = await run(demoIdentity, fakeReq({ method: 'POST', path: '/api/teams', cookie: COOKIE, authorization: 'Bearer ct_x.y' }));
    expect(r.next).toBe(false);
    expect(r.reply.status).toBe(403);
  });

  test('a denied read is denied in any letter case, as the router matches it', async () => {
    const r = await run(demoIdentity, fakeReq({ path: '/API/Data/Export', cookie: COOKIE }));
    expect(r.next).toBe(false);
  });

  test('a device token is never the demo, so it is left alone', async () => {
    const r = await run(demoIdentity, fakeReq({ method: 'POST', path: '/api/sync', authorization: 'Bearer ct_abc123' }));
    expect(r.next).toBe(true);
  });
});

describe('everyone else', () => {
  test('a normal user writes as before', async () => {
    const r = await run(normalIdentity, fakeReq({ method: 'POST', path: '/api/tasks', cookie: COOKIE }));
    expect(r.next).toBe(true);
    expect(r.reply.status).toBeUndefined();
  });

  test('a request without a session cookie is not looked up at all', async () => {
    let asked = 0;
    const identity = async () => { asked++; return demoIdentity(); };
    const r = await run(identity, fakeReq({ method: 'POST', path: '/api/tasks' }));
    expect(r.next).toBe(true);
    expect(asked).toBe(0);
  });

  test('a server without a demo account looks no session up', async () => {
    delete process.env.DEMO_EMAIL;
    try {
      let asked = 0;
      const identity = async () => { asked++; return demoIdentity(); };
      const r = await run(identity, fakeReq({ method: 'POST', path: '/api/tasks', cookie: COOKIE }));
      expect(r.next).toBe(true);
      expect(asked).toBe(0);
    } finally { process.env.DEMO_EMAIL = DEMO; }
  });

  test('a session that resolves to nothing passes', async () => {
    const r = await run(anonymous, fakeReq({ method: 'POST', path: '/api/tasks', cookie: COOKIE }));
    expect(r.next).toBe(true);
  });

  test('a failing lookup fails open, so auth trouble cannot block a write', async () => {
    const identity = async () => { throw new Error('database is down'); };
    const r = await run(identity, fakeReq({ method: 'POST', path: '/api/tasks', cookie: COOKIE }));
    expect(r.next).toBe(true);
  });

  test('the demo message names the install command, so the refusal is actionable', () => {
    expect(DEMO_WRITE_MESSAGE).toContain('demo');
    expect(DEMO_WRITE_MESSAGE.toLowerCase()).toContain('install');
  });
});
