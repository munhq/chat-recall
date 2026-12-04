/**
 * Admin bootstrap tokens over /api/tenants/:slug/tokens.
 *
 * The demo seeder signs in as the demo member, so the admin route must mint a
 * token OWNED BY that member (the token carries the member's user_sub) and must
 * refuse an address that is not in the tenant. A token with no owner writes as
 * `device:<id>`, which the member's web session never sees.
 *
 * Uses AUTH_DEV_USER=1 + x-dev-user so a team and its owner need no identity
 * provider, with an isolated CHAT_RECALL_DATA_DIR.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ADMIN_KEY = 'team-admin-test-key';
let dataDir: string;
const prev: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const k of ['CHAT_RECALL_DATA_DIR', 'AUTH_DEV_USER', 'ADMIN_KEY']) prev[k] = process.env[k];
  dataDir = mkdtempSync(join(tmpdir(), 'cr-teams-test-'));
  process.env.CHAT_RECALL_DATA_DIR = dataDir;
  process.env.AUTH_DEV_USER = '1';
  process.env.ADMIN_KEY = ADMIN_KEY;
});

afterAll(() => {
  for (const k of Object.keys(prev)) {
    if (prev[k] === undefined) delete process.env[k];
    else process.env[k] = prev[k];
  }
  rmSync(dataDir, { recursive: true, force: true });
});

async function setup(): Promise<Express> {
  const teamsRouter = (await import('./teams.js')).default;
  const app = express();
  app.use(express.json());
  app.use('/api', teamsRouter);
  return app;
}

/** Create a team owned by alice (her dev-user email is alice@dev.local). */
async function createTeam(app: Express, name: string): Promise<string> {
  const created = await request(app).post('/api/teams').set('x-dev-user', 'alice').send({ name });
  expect(created.status).toBe(200);
  return created.body.slug as string;
}

describe('POST /api/tenants/:slug/tokens (admin bootstrap)', () => {
  test('mints a token owned by the member of the given email', async () => {
    const app = await setup();
    const slug = await createTeam(app, 'Admin Tokens Inc');

    const minted = await request(app)
      .post(`/api/tenants/${slug}/tokens`)
      .set('x-admin-key', ADMIN_KEY)
      .send({ device_id: 'demo-seeder', email: 'alice@dev.local' });
    expect(minted.status).toBe(200);
    expect(minted.body.token).toMatch(/^ct_[a-f0-9]{48}$/);
    expect(minted.body.device_id).toBe('demo-seeder');

    const { createControlPlane } = await import('../imports.js');
    const cp = await createControlPlane();
    try {
      const info = await cp.resolveAgentToken(minted.body.token);
      expect(info).toMatchObject({ tenant: slug, deviceId: 'demo-seeder', userSub: 'alice' });
    } finally {
      await cp.close();
    }
  });

  test('refuses an email that is not a member of the tenant', async () => {
    const app = await setup();
    const slug = await createTeam(app, 'Admin Tokens Nonmember');

    const res = await request(app)
      .post(`/api/tenants/${slug}/tokens`)
      .set('x-admin-key', ADMIN_KEY)
      .send({ device_id: 'demo-seeder', email: 'mallory@dev.local' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'no member with that email in this tenant' });
  });

  test('refuses a request with no admin key', async () => {
    const app = await setup();
    const slug = await createTeam(app, 'Admin Tokens No Key');

    const res = await request(app)
      .post(`/api/tenants/${slug}/tokens`)
      .send({ device_id: 'demo-seeder', email: 'alice@dev.local' });
    expect(res.status).toBe(401);
  });
});

/**
 * The admin device list.
 *
 * The seeding script cannot read `/api/teams/:slug/tokens`: it holds a device
 * token, not a user session, so the member route answers 401. The demo tenant
 * must end a run with exactly one live device, and that fact has to be
 * checkable from the script and from an operator who has only the admin key.
 */
describe('GET /api/tenants/:slug/tokens (admin device list)', () => {
  test('lists the connected devices of the tenant', async () => {
    const app = await setup();
    const slug = await createTeam(app, 'Admin Devices Inc');

    const minted = await request(app)
      .post(`/api/tenants/${slug}/tokens`)
      .set('x-admin-key', ADMIN_KEY)
      .send({ device_id: 'demo-seeder', email: 'alice@dev.local' });
    expect(minted.status).toBe(200);

    const listed = await request(app)
      .get(`/api/tenants/${slug}/tokens`)
      .set('x-admin-key', ADMIN_KEY);
    expect(listed.status).toBe(200);
    expect(listed.body.devices).toHaveLength(1);
    expect(listed.body.devices[0]).toMatchObject({ deviceId: 'demo-seeder', revoked: false });
    // The list is metadata only: a token hash must never travel to a client.
    expect(JSON.stringify(listed.body)).not.toContain(minted.body.token);
  });

  test('leaves a revoked device out, and adds it with includeRevoked', async () => {
    const app = await setup();
    const slug = await createTeam(app, 'Admin Devices History Inc');

    for (const device_id of ['demo-seeder', 'old-laptop']) {
      const minted = await request(app)
        .post(`/api/tenants/${slug}/tokens`)
        .set('x-admin-key', ADMIN_KEY)
        .send({ device_id, email: 'alice@dev.local' });
      expect(minted.status).toBe(200);
    }
    await request(app)
      .delete(`/api/tenants/${slug}/tokens/old-laptop`)
      .set('x-admin-key', ADMIN_KEY);

    const live = await request(app)
      .get(`/api/tenants/${slug}/tokens`)
      .set('x-admin-key', ADMIN_KEY);
    expect(live.body.devices).toEqual([
      expect.objectContaining({ deviceId: 'demo-seeder', revoked: false }),
    ]);

    const history = await request(app)
      .get(`/api/tenants/${slug}/tokens?includeRevoked=1`)
      .set('x-admin-key', ADMIN_KEY);
    expect(history.body.devices).toHaveLength(2);
    expect(history.body.devices).toEqual(expect.arrayContaining([
      expect.objectContaining({ deviceId: 'old-laptop', revoked: true }),
    ]));
  });

  test('refuses without the admin key', async () => {
    const app = await setup();
    const slug = await createTeam(app, 'Admin Devices No Key');

    const res = await request(app).get(`/api/tenants/${slug}/tokens`);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'admin key required' });
  });
});

/**
 * The admin device revoke.
 *
 * The demo tenant is public: a visitor who signs in on their own machine mints
 * a device token there, and its name would show up for the next visitor. The
 * seeding run holds a device token, not a user session, so the member revoke
 * route is closed to it; the admin twin revokes by device id, and the list of
 * the tenant then holds one live device again.
 */
describe('DELETE /api/tenants/:slug/tokens/:deviceId (admin device revoke)', () => {
  test('revokes another device and leaves the seeded one live', async () => {
    const app = await setup();
    const slug = await createTeam(app, 'Admin Revoke Inc');

    for (const device_id of ['demo-seeder', 'visitor-laptop']) {
      const minted = await request(app)
        .post(`/api/tenants/${slug}/tokens`)
        .set('x-admin-key', ADMIN_KEY)
        .send({ device_id, email: 'alice@dev.local' });
      expect(minted.status).toBe(200);
    }

    const revoked = await request(app)
      .delete(`/api/tenants/${slug}/tokens/visitor-laptop`)
      .set('x-admin-key', ADMIN_KEY);
    expect(revoked.status).toBe(200);
    expect(revoked.body).toEqual({ revoked: 'visitor-laptop' });

    const listed = await request(app)
      .get(`/api/tenants/${slug}/tokens`)
      .set('x-admin-key', ADMIN_KEY);
    expect(listed.status).toBe(200);
    expect(listed.body.devices).toHaveLength(1);
    expect(listed.body.devices[0].deviceId).toBe('demo-seeder');
    // A revoked row is history: the default leaves it out, and the full record
    // is one query away without rewriting the row.
    const history = await request(app)
      .get(`/api/tenants/${slug}/tokens?includeRevoked=1`)
      .set('x-admin-key', ADMIN_KEY);
    expect(history.body.devices).toHaveLength(2);
    expect(history.body.devices).toEqual(expect.arrayContaining([
      expect.objectContaining({ deviceId: 'visitor-laptop', revoked: true }),
    ]));
  });

  test('answers 404 for a device with no active token', async () => {
    const app = await setup();
    const slug = await createTeam(app, 'Admin Revoke Missing');

    const res = await request(app)
      .delete(`/api/tenants/${slug}/tokens/never-minted`)
      .set('x-admin-key', ADMIN_KEY);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'no active token for that device' });
  });

  test('refuses without the admin key', async () => {
    const app = await setup();
    const slug = await createTeam(app, 'Admin Revoke No Key');

    const res = await request(app).delete(`/api/tenants/${slug}/tokens/visitor-laptop`);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'admin key required' });
  });
});

describe('the admin key on a user provider (the hosted service)', () => {
  // On the hosted service AUTH_PROVIDER=better-auth and there is no browser
  // session in the caller: the demo seeder is a CronJob with ADMIN_KEY. The
  // session check answers false for it, so the key must still open the tenant
  // bootstrap routes or the seeding run cannot mint, list or revoke a device.
  test('a key-only caller mints a device token', async () => {
    const prevProvider = process.env.AUTH_PROVIDER;
    process.env.AUTH_PROVIDER = 'better-auth';
    try {
      const app = await setup();
      const slug = await createTeam(app, 'Hosted Bootstrap Inc');

      const minted = await request(app)
        .post(`/api/tenants/${slug}/tokens`)
        .set('x-admin-key', ADMIN_KEY)
        .send({ device_id: 'demo-seeder', email: 'alice@dev.local' });
      expect(minted.status).toBe(200);
      expect(minted.body.token).toMatch(/^ct_[a-f0-9]{48}$/);

      const listed = await request(app)
        .get(`/api/tenants/${slug}/tokens`)
        .set('x-admin-key', ADMIN_KEY);
      expect(listed.status).toBe(200);
      expect(listed.body.devices).toHaveLength(1);
    } finally {
      if (prevProvider === undefined) delete process.env.AUTH_PROVIDER;
      else process.env.AUTH_PROVIDER = prevProvider;
    }
  });

  test('a wrong key still answers 401', async () => {
    const prevProvider = process.env.AUTH_PROVIDER;
    process.env.AUTH_PROVIDER = 'better-auth';
    try {
      const app = await setup();
      const slug = await createTeam(app, 'Hosted Bootstrap Wrong');

      const wrong = await request(app)
        .get(`/api/tenants/${slug}/tokens`)
        .set('x-admin-key', 'not-the-key');
      expect(wrong.status).toBe(401);
      expect(wrong.body).toEqual({ error: 'admin key required' });
    } finally {
      if (prevProvider === undefined) delete process.env.AUTH_PROVIDER;
      else process.env.AUTH_PROVIDER = prevProvider;
    }
  });
});
