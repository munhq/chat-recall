/** DELETE /api/me: each refusal comes before the first delete. */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createControlPlane } from '../imports.js';

const CONFIRM = { confirm: 'delete my account' };
const prev: Record<string, string | undefined> = {};
let dataDir: string;
let app: Express;

beforeAll(async () => {
  for (const k of ['CHAT_RECALL_DATA_DIR', 'AUTH_DEV_USER']) prev[k] = process.env[k];
  dataDir = mkdtempSync(join(tmpdir(), 'cr-me-delete-'));
  process.env.CHAT_RECALL_DATA_DIR = dataDir;
  process.env.AUTH_DEV_USER = '1';
  app = express();
  app.use(express.json());
  app.use('/api', (await import('./teams.js')).default);
});
afterAll(() => {
  for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(dataDir, { recursive: true, force: true });
});

const as = (user: string) => ({
  remove: (body: object) => request(app).delete('/api/me').set('x-dev-user', user).send(body),
  team: async () => (await request(app).post('/api/teams').set('x-dev-user', user).send({ name: `${user} team` })).body.slug as string,
  teams: async () => (await request(app).get('/api/me').set('x-dev-user', user)).body.teams.length as number,
});

describe('DELETE /api/me', () => {
  test('refuses without the phrase, and keeps the workspace', async () => {
    const alice = as('alice');
    await alice.team();
    expect((await alice.remove({ confirm: 'yes' })).status).toBe(400);
    expect(await alice.teams()).toBe(1);
  });

  test('refuses a token of a tool', async () => {
    const r = await as('alice').remove(CONFIRM).set('authorization', 'Bearer example');
    expect(r.status).toBe(403);
  });

  test('refuses while a subscription is active', async () => {
    const bob = as('bob');
    const slug = await bob.team();
    const cp = await createControlPlane();
    try { await cp.setEntitlement(slug, { status: 'active', plan: 'solo', stripeSubscriptionId: 'sub_example' }); } finally { await cp.close(); }
    const r = await bob.remove(CONFIRM);
    expect([r.status, r.body.code]).toEqual([409, 'has_subscription']);
    expect(await bob.teams()).toBe(1);
  });

  test('refuses while other people use the workspace', async () => {
    const carol = as('carol');
    const slug = await carol.team();
    const cp = await createControlPlane();
    try {
      const { invite } = await cp.createInvite(slug, 'member', null, 'carol');
      await cp.redeemInvite('dave', 'dave@dev.local', invite);
      expect(await cp.listMembers(slug)).toHaveLength(2);
    } finally { await cp.close(); }
    const r = await carol.remove(CONFIRM);
    expect([r.status, r.body.code]).toEqual([409, 'has_members']);
    expect(await carol.teams()).toBe(1);
  });

  test('a person can leave a team, and the team stays', async () => {
    const cp = await createControlPlane();
    try {
      const [team] = await cp.listMemberships('dave');
      await cp.removeMember(team.team_slug, 'dave');
      expect(await cp.listMemberships('dave')).toEqual([]);
      expect(await cp.listMembers(team.team_slug)).toHaveLength(1);
    } finally { await cp.close(); }
  });
});
