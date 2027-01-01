/**
 * The table toolkit_items follows each write of a toolkit item, and its columns are those of `toolkitItemOf`.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { closePgPools, ensurePgSchema, openPgPool, tenantQuery } from '@chat-recall/engine/core/store/pg-pool.js';
import { TOOLKIT_SOURCE_TYPES, toolkitItemOf } from '@chat-recall/engine/core/store/toolkit-item.js';
import { NAME_FIELD } from '@chat-recall/engine/core/toolkit-sync.js';
import { runUnrestricted, runWithAuthor, runWithTenant } from '@chat-recall/engine/core/store/tenant-context.js';
import { pgTestUrl } from '@chat-recall/engine/test-support/pg-urls.js';
import { createStore, type SourceType } from '../imports.js';

const PG_URL = pgTestUrl();
const TENANT = `toolkit_items_${process.pid}`;
const ALICE = { sub: 'alice', device: 'dev-1' };
const BOB = { sub: 'bob', device: 'dev-2' };
/** JSON.stringify writes half of a surrogate pair and a NUL as escapes that jsonb refuses. */
const HARD_TEXT = `cut \ud83d and \u0000 and \\u0000 end`;

const EXTRAS: Array<Record<string, unknown>> = [
  {},
  { tool: 'codex', syncedDeviceId: 'dev-9', readonly: true },
  { tool: '', shared: true, readonly: false },
  { tool: 'pi', body: HARD_TEXT },
  { readonly: null, shared: 'yes' },
];

(PG_URL ? describe : describe.skip)('toolkit_items (postgres)', () => {
  const saved = process.env.CHAT_RECALL_STORAGE;
  let pool: Awaited<ReturnType<typeof openPgPool>>;

  const sql = async (text: string, params: unknown[] = []): Promise<any[]> =>
    (await runUnrestricted(() => tenantQuery(pool, TENANT, text, [TENANT, ...params]))).rows;
  const as = <T>(who: typeof ALICE, work: (store: Awaited<ReturnType<typeof createStore>>) => Promise<T>): Promise<T> =>
    runWithTenant(TENANT, () => runWithAuthor(who, async () => {
      const store = await createStore();
      try { return await work(store); } finally { await store.close(); }
    }));
  const item = (sourceType: string, id: string, extra: Record<string, unknown>, mtime = 1) => ({
    id, sourceType: sourceType as SourceType, title: `Title of ${id}`, projectPath: '', filePath: '', mtime, contentPreview: '', extra,
  });
  const names = (who: typeof ALICE) => as(who, async (store) => (await store.listToolkitItems(['skill'], 100)).map((row) => row.name));
  const expected = async () => (await sql(`SELECT id, source_type, title, extra_json FROM memory_metadata WHERE tenant=$1 AND source_type <> 'session' ORDER BY source_type, id`)).map(toolkitItemOf);
  const stored = () => sql(`SELECT id, source_type, name, tool, device, readonly, shared FROM toolkit_items WHERE tenant=$1 ORDER BY source_type, id`);

  beforeAll(async () => {
    process.env.CHAT_RECALL_STORAGE = 'postgres';
    await ensurePgSchema(PG_URL!);
    pool = await openPgPool(PG_URL!);
    await sql(`INSERT INTO tenants (tenant, display_name, created_at) VALUES ($1, $1, 1) ON CONFLICT DO NOTHING`);
    const all = TOOLKIT_SOURCE_TYPES.flatMap((type) => EXTRAS.flatMap((extra, n) => {
      const field = NAME_FIELD[(type === 'claude_md' ? 'instructions' : type) as keyof typeof NAME_FIELD] ?? 'name';
      return [item(type, `${type}-${n}`, extra), item(type, `${type}-${n}-named`, { ...extra, [field]: `name ${n}` })];
    }));
    await as(ALICE, (store) => store.setItems([...all, item('session', 'a-session', { tool: 'claude' })]));
  }, 60_000);

  afterAll(async () => {
    if (pool) {
      await sql(`DELETE FROM memory_metadata WHERE tenant=$1`);
      await sql(`DELETE FROM tenants WHERE tenant=$1`);
    }
    await closePgPools();
    process.env.CHAT_RECALL_STORAGE = saved;
  });

  test('a row of each type has the columns of toolkitItemOf, and a session has no row', async () => {
    const rows = await stored();
    expect(rows).toHaveLength(TOOLKIT_SOURCE_TYPES.length * EXTRAS.length * 2);
    expect(rows).toEqual(await expected());
  });

  test('a text that is not JSON gives no fields', async () => {
    await sql(`UPDATE memory_metadata SET extra_json='{"tool":' WHERE tenant=$1 AND id='mcp-1'`);
    expect(await stored()).toEqual(await expected());
  });

  test('a row follows an update and a delete of its item', async () => {
    await as(ALICE, (store) => store.setItem(item('skill', 'moving', { skillName: 'one' })));
    await as(ALICE, (store) => store.setItem(item('skill', 'moving', { skillName: 'two', tool: 'codex' }, 9)));
    expect(await sql(`SELECT name, tool, mtime::int FROM toolkit_items WHERE tenant=$1 AND id='moving'`)).toEqual([{ name: 'two', tool: 'codex', mtime: 9 }]);
    await sql(`DELETE FROM memory_metadata WHERE tenant=$1 AND id='moving'`);
    expect(await stored()).toEqual(await expected());
  });

  test('a member sees the row of another member only for a shared project', async () => {
    await as(BOB, (store) => store.setItem({ ...item('skill', 'of-bob', { skillName: 'of bob' }), projectId: 'p1' }));
    expect(await names(BOB)).toEqual(['of bob']);
    expect(await names(ALICE)).not.toContain('of bob');
    await sql(`INSERT INTO team_project_shares (team_slug, owner_sub, project_id, shared_at) VALUES ($1, 'bob', 'p1', 1)`);
    try {
      expect(await names(ALICE)).toContain('of bob');
      await sql(`UPDATE memory_metadata SET project_id='p2' WHERE tenant=$1 AND id='of-bob'`);
      expect(await names(ALICE)).not.toContain('of bob');
    } finally { await sql(`DELETE FROM team_project_shares WHERE team_slug=$1`); }
  });
});
