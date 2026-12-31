/**
 * GET /api/me sends three statements: the session, its user, and the teams.
 *
 * On 2026-12-30 a request took 536 ms while the database host read 580 MB/s from its disk,
 * and 509 ms of it was one statement (issue #112). The route sent eight statements, one
 * after the other: it checked the session two times, each check read the signing keys for a
 * JWT header, and the first-recall marker had a statement of its own. Each statement is one
 * more chance to meet such a stall.
 *
 * The session is a real one of better-auth, and the test reads the statements at the
 * `pg` client. The auth tables are in a schema of their own.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import pg from 'pg';
import { closePgPools, openPgPool, tenantQuery } from '@chat-recall/engine/core/store/pg-pool.js';
import { createControlPlane, type ControlPlane } from '@chat-recall/engine/core/store/control-plane.js';
import { pgAdminUrl, pgTestUrl } from '@chat-recall/engine/test-support/pg-urls.js';
import { job } from '../data/rules.js';
import { __setAuthKits } from '../util/auth-kit.js';
import { FIRST_RECALL_KEY } from '../util/first-recall.js';
import { __auth, __resetAuth, passwordSession, runAuthMigrations } from '../auth/better-auth.js';
import teamsRouter from './teams.js';

const url = pgTestUrl();
const run = randomUUID().replace(/-/g, '').slice(0, 12);
const schema = `me_${run}`;
const PASSWORD = 'twelve-characters';
const OPERATOR = `operator-${run}@example.com`;
const MEMBER = `member-${run}@example.com`;
const FIRST_RECALL_AT = 1_700_000_000_000;

const ENV = ['DATABASE_URL', 'CHAT_RECALL_STORAGE', 'AUTH_PROVIDER', 'AUTH_DEV_USER', 'BETTER_AUTH_SECRET', 'BETTER_AUTH_URL', 'ADMIN_EMAILS'] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

describe.skipIf(!url)('GET /api/me (postgres, better-auth)', () => {
  let admin: pg.Pool;
  let cp: ControlPlane;
  let app: express.Express;
  let slugs: string[] = [];
  const subs: Record<string, string> = {};
  const tokens: Record<string, string> = {};

  // The statements of one request. The index build of the schema runs in the background, outside this context.
  let sent: string[] = [];
  const statements = new AsyncLocalStorage<string[]>();
  const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;

  async function me(email: string): Promise<request.Response> {
    sent = [];
    return request(app).get('/api/me').set('authorization', `Bearer ${tokens[email]}`);
  }

  beforeAll(async () => {
    // The pools keep the `query` of a client from the time it connects, so this comes before the first connection.
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string })?.text;
      statements.getStore()?.push(String(text).replace(/\s+/g, ' ').trim());
      return query.apply(this, args);
    } as never;

    admin = new pg.Pool({ connectionString: pgAdminUrl() ?? url, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema} AUTHORIZATION "${decodeURIComponent(new URL(url!).username)}"`);
    const own = new URL(url!);
    own.searchParams.set('options', `-c search_path=${schema},public`);
    Object.assign(process.env, {
      DATABASE_URL: own.toString(),
      CHAT_RECALL_STORAGE: 'postgres',
      AUTH_PROVIDER: 'better-auth',
      BETTER_AUTH_SECRET: 'me-route-test-secret-0123456789abcdef',
      BETTER_AUTH_URL: 'https://chatrecall.example',
      ADMIN_EMAILS: OPERATOR,
    });
    delete process.env.AUTH_DEV_USER;
    __setAuthKits(await import('@munhq/auth'), await import('@munhq/mcp-kit'));
    await __resetAuth();
    await runAuthMigrations();

    await job('test', async () => {
      const { hashPassword } = await import('better-auth/crypto');
      const internal = (await __auth().$context).internalAdapter;
      for (const email of [OPERATOR, MEMBER]) {
        const user = await internal.createUser({ email, emailVerified: true, name: email }, { method: 'admin' } as never);
        await internal.linkAccount({ userId: user.id, providerId: 'credential', accountId: user.id, password: await hashPassword(PASSWORD) });
        subs[email] = user.id;
        tokens[email] = (await passwordSession(email, PASSWORD)).token;
      }
      cp = await createControlPlane();
      // Two teams of the member, in the order of their names: the marker is the one of the first team.
      const second = await cp.createTeam('Zeta', subs[MEMBER], MEMBER);
      const first = await cp.createTeam('Acme', subs[MEMBER], MEMBER);
      slugs = [first.slug, second.slug];
      await cp.setTenantSetting(first.slug, FIRST_RECALL_KEY, String(FIRST_RECALL_AT));
      await cp.setTenantSetting(second.slug, FIRST_RECALL_KEY, '1');
    });

    app = express();
    app.use((_req, _res, next) => { statements.run(sent, () => void job('test', async () => { next(); })); });
    app.use('/api', teamsRouter);
  }, 60_000);

  afterAll(async () => {
    pg.Client.prototype.query = query as never;
    for (const slug of slugs) await cp.deleteTenant(slug).catch(() => {});
    await cp?.close().catch(() => {});
    await __resetAuth();
    await closePgPools();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  test('a member gets the teams and the marker of the first team, with three statements', async () => {
    const res = await me(MEMBER);
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ sub: subs[MEMBER], email: MEMBER });
    expect(res.body.teams).toEqual([
      { team_slug: slugs[0], name: 'Acme', role: 'owner' },
      { team_slug: slugs[1], name: 'Zeta', role: 'owner' },
    ]);
    expect(res.body.firstRecallAt).toBe(FIRST_RECALL_AT);
    expect(res.body.isOperator).toBe(false);

    expect(sent, sent.join('\n')).toHaveLength(3);
    expect(sent[0]).toContain('"session"');
    expect(sent[1]).toContain('"user"');
    expect(sent[2]).toContain('memberships');
  });

  test('an operator with no team gets the operator flag from the same session check', async () => {
    const res = await me(OPERATOR);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ isOperator: true, teams: [], firstRecallAt: null });
    expect(sent, sent.join('\n')).toHaveLength(3);
  });

  test('a person deletes their account, with the rows of their workspace and their sessions', async () => {
    const email = `leaver-${run}@example.com`;
    await job('test', async () => {
      const { hashPassword } = await import('better-auth/crypto');
      const internal = (await __auth().$context).internalAdapter;
      const user = await internal.createUser({ email, emailVerified: true, name: email }, { method: 'admin' } as never);
      await internal.linkAccount({ userId: user.id, providerId: 'credential', accountId: user.id, password: await hashPassword(PASSWORD) });
      await passwordSession(email, PASSWORD);
      const { slug } = await cp.createTeam('Leaver', user.id, email);
      const pool = await openPgPool();
      const rows = async (tenant: string) => Number((await tenantQuery(pool, tenant, 'SELECT count(*) AS n FROM kv_store WHERE tenant = $1', [tenant])).rows[0].n);
      for (const tenant of [slug, slugs[0]]) {
        await tenantQuery(pool, tenant, `INSERT INTO kv_store (tenant, scope, key, value, updated_at) VALUES ($1, 'test', 'k', 'v', 0)`, [tenant]);
      }
      expect(await cp.deleteAccount(email, user.id)).toMatchObject({ deleted: false, tenants: [slug] });
      expect(await cp.deleteTenant(slug)).toBe(true);
      expect([await rows(slug), await rows(slugs[0])]).toEqual([0, 1]);
      expect(await cp.deleteAccount(email, user.id)).toEqual({ deleted: true });
      const left = await pool.query(`SELECT (SELECT count(*) FROM "user" WHERE id = $1) + (SELECT count(*) FROM "session" WHERE "userId" = $1) + (SELECT count(*) FROM "account" WHERE "userId" = $1) AS n`, [user.id]);
      expect(Number(left.rows[0].n)).toBe(0);
    });
    expect((await me(MEMBER)).status).toBe(200);
  });

  test('a request with no live session gets 401', async () => {
    const res = await request(app).get('/api/me').set('authorization', 'Bearer not-a-session');
    expect(res.status).toBe(401);
  });
});
