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
import { itemHead } from '@chat-recall/engine/core/store/item-head.js';
import { NAME_FIELD } from '@chat-recall/engine/core/toolkit-sync.js';
import { runUnrestricted, runWithAuthor, runWithTenant } from '@chat-recall/engine/core/store/tenant-context.js';
import { pgTestUrl } from '@chat-recall/engine/test-support/pg-urls.js';
import { createStore } from '../imports.js';
import { job } from '../data/rules.js';
import { fillToolkitHeads } from '../services/item-heads.js';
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

  test('the matrix follows a write of an earlier version, and the fill writes the head of its item', async () => {
    const extra = JSON.stringify({ tool: 'codex', skillName: 's2', syncedDeviceId: 'dev-3', body: 'text'.repeat(500) });
    await sql(`UPDATE memory_metadata SET extra_json=$2, indexed_at=indexed_at+1 WHERE tenant=$1 AND id='claude_skill_s2'`, [extra]);
    await sql(`UPDATE memory_metadata SET extra_head=NULL, extra_head_at=NULL WHERE tenant=$1 AND id='claude_skill_s3'`);
    const before = (await get('/api/toolkit/matrix')).body.skill;
    expect(before.s2).toEqual({ 'dev-3:codex': 'claude_skill_s2' });
    expect(before.s3).toEqual({ 'dev-1:claude': 'claude_skill_s3' });

    expect(await job('item-heads', () => fillToolkitHeads())).toBe(2);

    const { rows } = await sql(`SELECT extra_head FROM memory_metadata WHERE tenant=$1 AND id IN ('claude_skill_s2', 'claude_skill_s3') AND extra_head_at=indexed_at ORDER BY id`);
    expect(rows.map((r: any) => JSON.parse(r.extra_head))).toEqual([
      { tool: 'codex', skillName: 's2', syncedDeviceId: 'dev-3' },
      { tool: 'claude', skillName: 's3', syncedDeviceId: 'dev-1' },
    ]);
    expect((await get('/api/toolkit/matrix')).body.skill).toEqual(before);
    expect(await job('item-heads', () => fillToolkitHeads())).toBe(0);
  });

  test('the fill leaves a row with a short text', async () => {
    const extra = JSON.stringify({ tool: 'codex', skillName: 's4', syncedDeviceId: 'dev-4' });
    await sql(`UPDATE memory_metadata SET extra_json=$2, extra_head=NULL, extra_head_at=NULL WHERE tenant=$1 AND id='claude_skill_s4'`, [extra]);
    expect(await job('item-heads', () => fillToolkitHeads())).toBe(0);
    expect((await get('/api/toolkit/matrix')).body.skill.s4).toEqual({ 'dev-4:codex': 'claude_skill_s4' });
  });

  test('a head holds the name field of each type of the matrix', () => {
    for (const [type, field] of Object.entries(NAME_FIELD)) {
      const head = itemHead(type === 'instructions' ? 'claude_md' : type, { [field]: 'a-name', body: 'text' });
      expect(JSON.parse(head!)).toEqual({ [field]: 'a-name' });
    }
    expect(itemHead('session', { tool: 'claude' })).toBeNull();
  });
});
