/**
 * A sync answers when its rows are committed, and the bodies go to object storage
 * after the answer (issue #62). On 2026-12-28 one call to the bucket took 0.3 to
 * 1.0 s, and the request waited for each one.
 *
 * It drives the real route on Postgres as a role that row-level security applies to.
 * The object storage is a map in this process, and a test can hold or refuse its
 * uploads. It uses DATABASE_URL. With none, it starts a PostgreSQL of its own on
 * Linux x64.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import express from 'express';
import request from 'supertest';
import pg from 'pg';
import { afterCommitIdle } from '@chat-recall/engine/core/store/after-commit.js';
import { gunzipText, ObjectNotFound, resetObjectStore, setObjectStoreForTests } from '@chat-recall/engine/core/store/object-store.js';
import { closePgPools, ensurePgSchema, openPgPool, tenantQuery } from '@chat-recall/engine/core/store/pg-pool.js';
import { runUnrestricted } from '@chat-recall/engine/core/store/tenant-context.js';
import { pgTestUrl } from '@chat-recall/engine/test-support/pg-urls.js';
import { gzipSync } from 'node:zlib';
import { canEmbedPostgres, embeddedPostgres } from '../../../../test/embedded-postgres.js';

const GIVEN = pgTestUrl();
const TENANT = `after_commit_${process.pid}`;

(GIVEN || canEmbedPostgres ? describe : describe.skip)('a sync and its object storage (postgres)', () => {
  const saved = { url: process.env.DATABASE_URL, storage: process.env.CHAT_RECALL_STORAGE };
  const objects = new Map<string, Buffer>();
  let refuse = false;
  let puts = 0;
  const reads: string[] = [];
  let openReads = 0;
  let mostReads = 0;
  let gate: Promise<void> = Promise.resolve();
  let own: { url: string; stop: () => Promise<void> } | undefined;
  let pool: Awaited<ReturnType<typeof openPgPool>>;
  let app: express.Express;
  let token: string;
  let next = 0;

  const sql = async (text: string, params: unknown[] = []) =>
    (await runUnrestricted(() => tenantQuery(pool, TENANT, text, [TENANT, ...params]))).rows as any[];
  const newId = () => `55555555-1111-2222-3333-${String(++next).padStart(12, '0')}`;
  const turns = (n: number, word = 'turn') => Array.from({ length: n }, (_, i) => ({ line: i + 1, role: i % 2 ? 'assistant' : 'user', content: `${word} ${i}` }));
  const sync = (id: string, messages: object[], mtime: number, extra: object = {}) => request(app).post('/api/sync')
    .set('authorization', `Bearer ${token}`)
    .send({ conversations: [{ session_id: id, tool: 'claude', project_path: '/home/user/code/example', mtime, envelope: { v: 6, messages, subagents: [] }, ...extra }] });
  const base = async (id: string) => (await sql(
    `SELECT content_json, object_key, content_hash FROM content_cache WHERE tenant=$1 AND id=$2 AND source_type='session'`, [id]))[0];
  const chunks = (id: string) => sql(`SELECT chunk_id, text, ctid::text AS place FROM memory_chunks WHERE tenant=$1 AND item_id=$2 ORDER BY chunk_id`, [id]);
  const contents = (body: string) => (JSON.parse(body).messages as Array<{ content: string }>).map((m) => m.content);
  async function inStore<T>(work: (store: any) => Promise<T>): Promise<T> {
    const store = await (await import('../imports.js')).createStore({ tenant: TENANT } as any);
    try { return await runUnrestricted(() => work(store)); } finally { await store.close(); }
  }
  /** Hold each upload until the returned function runs. */
  function holdUploads(): () => void {
    let open!: () => void;
    gate = new Promise((done) => { open = done; });
    return open;
  }

  beforeAll(async () => {
    if (!GIVEN) own = await embeddedPostgres();
    const url = GIVEN ?? own!.url;
    process.env.DATABASE_URL = url;
    process.env.CHAT_RECALL_STORAGE = 'postgres';
    await ensurePgSchema(url);
    pool = await openPgPool(url);
    setObjectStoreForTests({
      bucket: 'bodies',
      put: async (key: string, body: Buffer) => { puts++; await gate; if (refuse) throw new Error('the storage is down'); objects.set(key, body); },
      get: async (key: string) => {
        reads.push(key);
        mostReads = Math.max(mostReads, ++openReads);
        await new Promise((done) => setTimeout(done, 5));
        openReads--;
        const body = objects.get(key);
        if (!body) throw new ObjectNotFound(key);
        return body;
      },
      delete: async (key: string) => { objects.delete(key); },
    });
    app = express();
    app.use(express.json({ limit: '32mb' }));
    app.use('/api/sync', (await import('./sync.js')).default);
    const plane = await (await import('../imports.js')).createControlPlane();
    try { token = await plane.mintAgentToken(TENANT, 'laptop', 'after-commit-author'); } finally { await plane.close(); }
  }, 120_000);

  beforeEach(() => { objects.clear(); refuse = false; gate = Promise.resolve(); });

  afterAll(async () => {
    await afterCommitIdle();
    resetObjectStore();
    if (pool) for (const table of ['raw_sessions', 'content_cache', 'memory_chunks', 'session_metadata', 'memory_metadata', 'agent_tokens']) await sql(`DELETE FROM ${table} WHERE tenant=$1`);
    await closePgPools();
    await own?.stop();
    if (saved.url === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved.url;
    if (saved.storage === undefined) delete process.env.CHAT_RECALL_STORAGE; else process.env.CHAT_RECALL_STORAGE = saved.storage;
  }, 60_000);

  test('the answer arrives while the uploads wait, and each body then moves to its object', async () => {
    const id = newId();
    const line = JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'from the archive' } });
    const json = JSON.stringify({ v: 1, tool: 'claude', mtime: 1000, files: [{ name: `${id}.jsonl`, text: `${line}\n` }] });
    const open = holdUploads();
    // With an upload in the request, this request ends only after the test does.
    const res = await sync(id, [], 1000, { raw_b64: gzipSync(json).toString('base64'), raw_size: Buffer.byteLength(json) });
    expect(res.status).toBe(200);
    expect(objects.size).toBe(0);
    const before = await base(id);
    expect(before.object_key).toBe('');
    expect(contents(before.content_json)).toEqual(['from the archive']);
    expect(contents((await inStore((s) => s.getCachedContentStale(id, 'session'))).content)).toEqual(['from the archive']);

    open();
    await afterCommitIdle();
    const after = await base(id);
    expect(after.content_json).toBe('');
    expect(gunzipText(objects.get(after.object_key)!)).toBe(before.content_json);
    const [raw] = await sql('SELECT gz, object_key FROM raw_sessions WHERE tenant=$1 AND session_id=$2', [id]);
    expect(raw.gz).toBeNull();
    expect(gunzipText(objects.get(raw.object_key)!)).toBe(json);
    expect(objects.size).toBe(2);
  }, 60_000);

  test('a body whose upload failed stays in its row, and the pass of the worker moves it', async () => {
    const id = newId();
    refuse = true;
    expect((await sync(id, turns(3), 1000)).status).toBe(200);
    await afterCommitIdle();
    expect(contents((await base(id)).content_json)).toEqual(['turn 0', 'turn 1', 'turn 2']);

    expect(await inStore((s) => s.moveBodiesToObjects())).toEqual({ moved: 0, failed: 1 });
    refuse = false;
    expect(await inStore((s) => s.moveBodiesToObjects())).toEqual({ moved: 1, failed: 0 });
    const row = await base(id);
    expect(row.content_json).toBe('');
    expect(contents(gunzipText(objects.get(row.object_key)!))).toEqual(['turn 0', 'turn 1', 'turn 2']);
    expect(await inStore((s) => s.moveBodiesToObjects())).toEqual({ moved: 0, failed: 0 });
  }, 60_000);

  /** Store a session, stage its rebuild in five parts, and give the function that sends the last part. `since` is the time of the session file. */
  async function stageRebuild(id: string, since = 0): Promise<() => Promise<request.Response>> {
    const part = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ line: from + i, role: 'user', content: `line ${from + i} ${'x'.repeat(20_000)}` }));
    const append = (from: number, n: number, final: boolean) => sync(id, part(from, n).map((m, i) => ({ ...m, line: i + 1 })), since + 2000 + from,
      { append: true, base_offset: from * 100, from_offset: (from + n) * 100, base_line: from - 1, final });
    expect((await sync(id, part(1, 10), since + 1000, { from_offset: 1100 })).status).toBe(200);
    // The head holds fewer messages than the stored copy, so the server stages a rebuild.
    expect((await sync(id, part(1, 2), since + 2000, { from_offset: 300, chunk_head: true })).body.rebuild_staged).toEqual([id]);
    for (const from of [3, 5, 7, 9]) expect((await append(from, 2, false)).status).toBe(200);
    await afterCommitIdle();
    return async () => append(11, 2, true);
  }
  /** The rebuilt conversation is whole, and each body of it is an object that a row names. */
  async function expectRebuilt(id: string): Promise<void> {
    const text = (await chunks(id)).map((c) => c.text).join('\n');
    for (let n = 1; n <= 12; n++) expect(text).toContain(`line ${n} x`);
    const rows = await sql(`SELECT object_key FROM content_cache WHERE tenant=$1 AND (id=$2 OR id LIKE $2 || '%') AND content_bytes > 0`, [id]);
    expect(rows).toHaveLength(6);
    expect(rows.map((r) => r.object_key).sort()).toEqual([...objects.keys()].sort());
    const page = await inStore((s) => s.getSessionPage(id, { offset: 0, limit: 50 }));
    expect(page.total).toBe(12);
  }

  test('the last append of a rebuild reads no object, and the bodies move after its answer', async () => {
    const id = newId();
    const last = await stageRebuild(id);
    // The stored copy alone is an object: the head and the four parts wait in their rows.
    expect(objects.size).toBe(1);
    reads.length = 0;
    const open = holdUploads();
    expect((await last()).body.full_resync_needed).toEqual([]);
    expect(reads).toEqual([]);
    open();
    await afterCommitIdle();
    await expectRebuilt(id);
  }, 60_000);

  test('the worker leaves the parts of a rebuild that is still arriving, so its last append reads no object', async () => {
    const id = newId();
    const last = await stageRebuild(id, Date.now() - 10_000);
    expect(await inStore((s) => s.moveBodiesToObjects())).toEqual({ moved: 0, failed: 0 });
    reads.length = 0;
    expect((await last()).body.full_resync_needed).toEqual([]);
    expect(reads).toEqual([]);
    await afterCommitIdle();
    await expectRebuilt(id);
  }, 60_000);

  test('the last append of a rebuild that the worker moved reads each object one time, and the segments together', async () => {
    const id = newId();
    const last = await stageRebuild(id);
    expect(await inStore((s) => s.moveBodiesToObjects())).toEqual({ moved: 5, failed: 0 });
    reads.length = 0;
    mostReads = 0;
    expect((await last()).body.full_resync_needed).toEqual([]);
    const during = [...reads];
    await afterCommitIdle();
    expect(during).toHaveLength(5);
    expect(new Set(during).size).toBe(5);
    expect(mostReads).toBe(4);
    await expectRebuilt(id);
  }, 60_000);

  test('a body that a newer sync replaced during its upload does not come back', async () => {
    const id = newId();
    const open = holdUploads();
    expect((await sync(id, turns(2, 'old'), 1000)).status).toBe(200);
    expect((await sync(id, turns(3, 'new'), 2000)).status).toBe(200);
    open();
    await afterCommitIdle();
    const row = await base(id);
    expect([...objects.keys()]).toEqual([row.object_key]);
    expect(contents(gunzipText(objects.get(row.object_key)!))).toEqual(['new 0', 'new 1', 'new 2']);
  }, 60_000);

  test('a full sync writes only the chunks that changed, and an equal body keeps its object', async () => {
    const id = newId();
    const long = turns(8).map((m) => ({ ...m, content: `${m.content} ${'word '.repeat(300)}` }));
    expect((await sync(id, long, 1000)).status).toBe(200);
    await afterCommitIdle();
    const [first, key] = [await chunks(id), (await base(id)).object_key];
    puts = 0;
    expect(first.length).toBeGreaterThan(2);

    const client = pg.Client.prototype as any;
    const query = client.query;
    const written: number[] = [];
    client.query = function (this: unknown, ...args: any[]) {
      if (typeof args[0] === 'string' && args[0].startsWith('INSERT INTO memory_chunks')) written.push(args[1].length / 14);
      return query.apply(this, args);
    };
    try {
      expect((await sync(id, long, 2000)).status).toBe(200);
      expect(written).toEqual([]);
      expect(await chunks(id)).toEqual(first);
      await afterCommitIdle();
      expect((await base(id)).object_key).toBe(key);
      expect([...objects.keys()]).toEqual([key]);
      expect(puts).toBe(0);

      const changed = long.map((m, i) => (i === 7 ? { ...m, content: 'the last turn changed' } : m));
      expect((await sync(id, changed, 3000)).status).toBe(200);
      expect(written).toEqual([1]);
    } finally { client.query = query; }
    const last = await chunks(id);
    expect(last.filter((c) => !first.some((f) => f.place === c.place))).toHaveLength(1);
    expect(last.some((c) => c.text.includes('the last turn changed'))).toBe(true);

    // A chunk that the new view does not have is deleted.
    await sql(`UPDATE memory_chunks SET chunk_id = $3 WHERE tenant=$1 AND chunk_id=$2`, [last[0].chunk_id, `${id}:sync:9999`]);
    expect((await sync(id, long, 4000)).status).toBe(200);
    expect((await chunks(id)).map((c) => [c.chunk_id, c.text])).toEqual(first.map((c) => [c.chunk_id, c.text]));
    await afterCommitIdle();
  }, 60_000);
});
