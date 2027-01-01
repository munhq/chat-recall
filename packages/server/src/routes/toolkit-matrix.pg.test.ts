/**
 * GET /api/toolkit/matrix and /status read the name, the tool and the device of each toolkit item.
 *
 * On 2026-12-31 the p95 of the matrix was 998 ms over 6 hours (issue #119). In a request of
 * 1,018 ms the statement that lists the skills took 810 ms: it read the text of each skill and
 * of its files.
 *
 * The test takes the statements that the route sends, and reads the blocks of each one from
 * EXPLAIN (ANALYZE, BUFFERS) with the viewer that the route had.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import pg from 'pg';
import { closePgPools, ensurePgSchema, openPgPool, tenantQuery, tenantTx } from '@chat-recall/engine/core/store/pg-pool.js';
import { NAME_FIELD } from '@chat-recall/engine/core/toolkit-sync.js';
import { runUnrestricted, runWithAuthor, runWithTenant } from '@chat-recall/engine/core/store/tenant-context.js';
import { pgTestUrl } from '@chat-recall/engine/test-support/pg-urls.js';
import { createStore } from '../imports.js';
import router from './toolkit.js';

const PG_URL = pgTestUrl();
const TENANT = `toolkit_matrix_${process.pid}`;
const ALICE = { sub: 'alice', device: 'dev-1' };
const SKILLS = 300;
/** The rows of toolkit_items have about 200 bytes. The items themselves are over 1,500 blocks with their texts. */
const MAX_BLOCKS = 40;

interface Sent { sql: string; params: unknown[] }

(PG_URL ? describe : describe.skip)('the toolkit routes (postgres)', () => {
  const saved = process.env.CHAT_RECALL_STORAGE;
  let pool: Awaited<ReturnType<typeof openPgPool>>;
  let app: express.Express;

  const asAlice = <T>(work: () => Promise<T>): Promise<T> => runWithTenant(TENANT, () => runWithAuthor(ALICE, work));
  const sql = (text: string, params: unknown[] = []) => runUnrestricted(() => tenantQuery(pool, TENANT, text, [TENANT, ...params]));
  const skill = (n: number, device = 'dev-1') => ({
    id: `claude_skill_s${n}`, sourceType: 'skill' as const, title: `s${n}`, projectPath: '', filePath: '', mtime: n,
    contentPreview: 'A skill', extra: { tool: 'claude', skillName: `s${n}`, syncedDeviceId: device, body: randomBytes(30_000).toString('base64') },
  });
  const save = (items: Array<ReturnType<typeof skill>>) => asAlice(async () => {
    const store = await createStore();
    try { await store.setItems(items); } finally { await store.close(); }
  });

  beforeAll(async () => {
    process.env.CHAT_RECALL_STORAGE = 'postgres';
    await ensurePgSchema(PG_URL!);
    pool = await openPgPool(PG_URL!);
    app = express();
    app.use((_req, _res, next) => { runWithTenant(TENANT, () => runWithAuthor(ALICE, () => next())); });
    app.use('/api/toolkit', router);
    await sql(`INSERT INTO tenants (tenant, display_name, created_at) VALUES ($1, $1, 1) ON CONFLICT DO NOTHING`);
    await save(Array.from({ length: SKILLS }, (_, i) => skill(i + 1)));
  }, 60_000);

  afterAll(async () => {
    if (pool) {
      await sql(`DELETE FROM memory_metadata WHERE tenant=$1`);
      await sql(`DELETE FROM tenants WHERE tenant=$1`);
    }
    await closePgPools();
    process.env.CHAT_RECALL_STORAGE = saved;
  });

  /** What the route answers, and the statements on the items that it sends. */
  async function get(path: string): Promise<{ body: any; sent: Sent[] }> {
    const sent: Sent[] = [];
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
      if (typeof args[0] === 'string' && /memory_metadata|toolkit_items/.test(args[0])) sent.push({ sql: args[0], params: args[1] });
      return (query as any).apply(this, args);
    } as typeof query;
    try {
      const res = await request(app).get(path);
      expect(res.status).toBe(200);
      return { body: res.body, sent };
    } finally { pg.Client.prototype.query = query; }
  }

  async function blocks(path: string): Promise<number> {
    const { sent } = await get(path);
    expect(sent.length).toBeGreaterThan(0);
    let total = 0;
    for (const { sql: text, params } of sent) {
      const { rows } = await asAlice(() => tenantTx(pool, TENANT, (c: any) => c.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, params)));
      const plan = rows[0]['QUERY PLAN'][0].Plan;
      total += plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];
    }
    return total;
  }

  test(`the matrix of ${SKILLS} skills reads fewer than ${MAX_BLOCKS} blocks`, async () => {
    expect(await blocks('/api/toolkit/matrix')).toBeLessThan(MAX_BLOCKS);
  });

  test(`the counts of ${SKILLS} skills read fewer than ${MAX_BLOCKS} blocks`, async () => {
    expect(await blocks('/api/toolkit/status')).toBeLessThan(MAX_BLOCKS);
  });

  test('the matrix has a cell for each skill, and the status counts them', async () => {
    const { body } = await get('/api/toolkit/matrix');
    expect(Object.keys(body.skill)).toHaveLength(SKILLS);
    expect(body.skill.s7).toEqual({ 'dev-1:claude': 'claude_skill_s7' });
    expect((await get('/api/toolkit/status')).body.counts.skill.claude).toBe(SKILLS);
  });

  test('the matrix follows the next write of an item', async () => {
    await save([skill(1, 'dev-2')]);
    expect((await get('/api/toolkit/matrix')).body.skill.s1).toEqual({ 'dev-2:claude': 'claude_skill_s1' });
  });

  test('the matrix and the counts follow a statement that changes the text of an item', async () => {
    const extra = JSON.stringify({ tool: 'codex', skillName: 's2', syncedDeviceId: 'dev-3', body: 'text'.repeat(500) });
    await sql(`UPDATE memory_metadata SET extra_json=$2 WHERE tenant=$1 AND id='claude_skill_s2'`, [extra]);
    const { body } = await get('/api/toolkit/matrix');
    expect(body.skill.s2).toEqual({ 'dev-3:codex': 'claude_skill_s2' });
    expect(body.devices).toContain('dev-3');
    const { counts } = (await get('/api/toolkit/status')).body;
    expect(counts.skill.codex).toBe(1);
    expect(counts.skill.claude).toBe(SKILLS - 1);
  });

  test('a deleted item leaves the matrix and the counts', async () => {
    await sql(`DELETE FROM memory_metadata WHERE tenant=$1 AND id='claude_skill_s3'`);
    expect((await get('/api/toolkit/matrix')).body.skill.s3).toBeUndefined();
    expect((await get('/api/toolkit/status')).body.counts.skill.claude).toBe(SKILLS - 2);
  });

  test('a system item and a shared item are in the counts and have no cell', async () => {
    await save([
      { ...skill(401), extra: { ...skill(401).extra, readonly: true } as never },
      { ...skill(402), extra: { ...skill(402).extra, shared: true } as never },
    ]);
    const { body } = await get('/api/toolkit/matrix');
    expect(body.skill.s401).toBeUndefined();
    expect(body.skill.s402).toBeUndefined();
    expect((await get('/api/toolkit/status')).body.counts.skill.claude).toBe(SKILLS);
  });

  test('a cell has the name field of its type, or the title for an item with no name', async () => {
    const types = Object.entries(NAME_FIELD);
    await save(types.flatMap(([type, field]) => [`named-${type}`, `title-${type}`].map((name) => ({
      ...skill(500), id: `claude_${type}_${name}`, sourceType: (type === 'instructions' ? 'claude_md' : type) as 'skill', title: name.startsWith('title') ? name : 'a title',
      extra: { tool: 'claude', scope: 'user', syncedDeviceId: 'dev-1', ...(name.startsWith('named') ? { [field]: name } : {}) } as never,
    }))));
    const { body } = await get('/api/toolkit/matrix');
    for (const [type] of types) {
      expect(body[type][`named-${type}`]).toEqual({ 'dev-1:claude': `claude_${type}_named-${type}` });
      expect(body[type][`title-${type}`]).toEqual({ 'dev-1:claude': `claude_${type}_title-${type}` });
    }
  });
});
