/**
 * Auth-gating tests for POST /api/admin/accounts.
 *
 * The requireAdmin gate runs BEFORE the account code, so a refused call never
 * reaches better-auth and these tests need no Postgres and no auth instance.
 * The "gate opens" case asserts only that auth did NOT block (status is not
 * 401/403); the creation itself is exercised against a live server by
 * scripts/first-run-live.mjs.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import adminRouter from './admin.js';

let app: Express;
const orig = { ADMIN_KEY: process.env.ADMIN_KEY, AUTH_PROVIDER: process.env.AUTH_PROVIDER, AUTH_DEV_USER: process.env.AUTH_DEV_USER };

const body = { email: 'check@example.com', password: 'twelve-characters', team: 'check account' };

beforeAll(() => {
  app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
});
afterAll(() => {
  process.env.ADMIN_KEY = orig.ADMIN_KEY;
  process.env.AUTH_PROVIDER = orig.AUTH_PROVIDER;
  process.env.AUTH_DEV_USER = orig.AUTH_DEV_USER;
});
beforeEach(() => {
  delete process.env.ADMIN_KEY;
  delete process.env.AUTH_PROVIDER;
  delete process.env.AUTH_DEV_USER;
});

describe('POST /api/admin/accounts — self-host (ADMIN_KEY) gate', () => {
  test('disabled (fail-closed) when ADMIN_KEY is unset', async () => {
    const res = await request(app).post('/api/admin/accounts').send(body);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/disabled/i);
  });

  test('401 when ADMIN_KEY is set but the header is missing or wrong', async () => {
    process.env.ADMIN_KEY = 'sekret';
    expect((await request(app).post('/api/admin/accounts').send(body)).status).toBe(401);
    expect((await request(app).post('/api/admin/accounts').send(body).set('x-admin-key', 'nope')).status).toBe(401);
  });

  test('the key opens the gate and the body is then checked', async () => {
    process.env.ADMIN_KEY = 'sekret';
    const res = await request(app).post('/api/admin/accounts').set('x-admin-key', 'sekret').send({ email: 'not-an-email', password: 'twelve-characters' });
    // Past the gate: the validation of the body answers 400, not an auth code.
    expect(res.status).toBe(400);
  });

  test('the key opens the gate for a full body (not blocked by auth)', async () => {
    process.env.ADMIN_KEY = 'sekret';
    const res = await request(app).post('/api/admin/accounts').set('x-admin-key', 'sekret').send(body);
    expect([401, 403]).not.toContain(res.status); // auth passed; the account code may 500 without a DB
  });
});

describe('POST /api/admin/accounts — operator session gate', () => {
  test('401 without a session', async () => {
    process.env.AUTH_PROVIDER = 'keycloak';
    const res = await request(app).post('/api/admin/accounts').send(body);
    expect(res.status).toBe(401);
  });

  test('dev escape hatch (x-dev-admin) opens the gate', async () => {
    process.env.AUTH_PROVIDER = 'keycloak';
    process.env.AUTH_DEV_USER = '1';
    const res = await request(app).post('/api/admin/accounts').set('x-dev-admin', '1').send({ email: 'not-an-email', password: 'twelve-characters' });
    expect(res.status).toBe(400);
  });
});
