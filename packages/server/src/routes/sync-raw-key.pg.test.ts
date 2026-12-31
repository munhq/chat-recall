/**
 * An archive that came by key, on Postgres with RLS enforced: two requests with one key at
 * the same time, a request of another account, and a request that rolls back.
 * Gated on DATABASE_URL. The object storage is a map in this process.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import pg from 'pg';
import { gzipSync } from 'node:zlib';
import { ObjectNotFound, resetObjectStore, setObjectStoreForTests } from '@chat-recall/engine/core/store/object-store.js';
import { pgAdminUrl, pgTestUrl } from '@chat-recall/engine/test-support/pg-urls.js';

const PG_URL = pgTestUrl();
const TENANT = `raw_key_${process.pid}`;
const OTHER = `raw_key_other_${process.pid}`;

(PG_URL ? describe : describe.skip)('an archive by key (RLS enforced)', () => {
  const saved = process.env.CHAT_RECALL_STORAGE;
  const objects = new Map<string, Buffer>();
  let down = false;
  let admin: pg.Pool;
  let app: express.Express;
  let token: string;
  let otherToken: string;

  async function clean(): Promise<void> {
    for (const t of ['kv_store', 'raw_sessions', 'content_cache', 'memory_chunks', 'session_metadata', 'memory_metadata', 'agent_tokens']) {
      await admin.query(`DELETE FROM "${t}" WHERE tenant = ANY($1)`, [[TENANT, OTHER]]);
    }
  }

  beforeAll(async () => {
    process.env.CHAT_RECALL_STORAGE = 'postgres';
    admin = new pg.Pool({ connectionString: pgAdminUrl(), max: 2 });
    setObjectStoreForTests({
      bucket: 'archives',
      put: async (key: string, body: Buffer) => { objects.set(key, body); },
      get: async (key: string) => objects.get(key) ?? null,
      delete: async (key: string) => { objects.delete(key); },
      presignPut: (key: string) => `https://bucket.example.com/${key}`,
      getStream: async (key: string) => {
        if (down) throw new Error('the storage is down');
        const body = objects.get(key);
        if (!body) throw new ObjectNotFound(key);
        return (async function* () { yield body; })();
      },
    } as never);
    app = express();
    app.use(express.json({ limit: '32mb' }));
    app.use('/api/sync', (await import('./sync.js')).default);
    const plane = await (await import('../imports.js')).createControlPlane();
    try {
      token = await plane.mintAgentToken(TENANT, 'laptop', 'author');
      otherToken = await plane.mintAgentToken(OTHER, 'other-laptop', 'other-author');
    } finally { await plane.close(); }
  }, 60_000);
  afterAll(async () => {
    resetObjectStore();
    try { await clean(); } finally { await admin.end(); }
    if (saved === undefined) delete process.env.CHAT_RECALL_STORAGE; else process.env.CHAT_RECALL_STORAGE = saved;
  });

  const post = (tok: string, path: string, body: object) => request(app).post(`/api/sync${path}`).set('authorization', `Bearer ${tok}`).send(body);
  async function upload(id: string) {
    const line = JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'sent by key' } });
    const json = JSON.stringify({ v: 1, tool: 'claude', mtime: 1000, files: [{ name: `${id}.jsonl`, text: `${line}\n` }] });
    const gz = gzipSync(json);
    const res = await post(token, '/raw-upload/keys', { archives: [{ session_id: id, gz_size: gz.length }] });
    expect(res.status).toBe(200);
    const [{ raw_key, url }] = res.body.uploads as Array<{ raw_key: string; url: string }>;
    const object = url.slice('https://bucket.example.com/'.length);
    objects.set(object, gz);
    return { object, body: { conversations: [{ session_id: id, tool: 'claude', project_path: '/home/user/code/example', mtime: 1000, raw_key, raw_size: Buffer.byteLength(json) }] } };
  }
  const rows = async (tenant: string, id: string) => (await admin.query('SELECT object_key FROM raw_sessions WHERE tenant=$1 AND session_id=$2', [tenant, id])).rows as Array<{ object_key: string }>;

  test('a full send with no archive deletes the archive row with no bytes, and keeps a whole one', async () => {
    const { PARSER_VERSION } = await import('../imports.js');
    const ids = ['empty-row', 'whole-row', 'appended'].map((n) => `${TENANT}-${n}`);
    await admin.query(
      `INSERT INTO raw_sessions (tenant, session_id, tool, mtime, size, gz, object_key, captured_at)
       SELECT $1, id, 'claude', 1, 100, NULL, CASE WHEN id LIKE '%whole-row' THEN 'key-1' ELSE '' END, 1 FROM unnest($2::text[]) id`, [TENANT, ids]);
    const envelope = { v: PARSER_VERSION, messages: [{ role: 'user', content: 'a large session', line: 1 }], subagents: [] };
    const res = await post(token, '', { conversations: ids.map((session_id) => ({
      session_id, tool: 'claude', project_path: '/home/user/code/example', mtime: 2000, envelope,
      ...(session_id.endsWith('appended') ? { append: true, base_offset: 10, from_offset: 20 } : {}),
    })) });
    expect(res.status).toBe(200);
    const { rows } = await admin.query(`SELECT session_id FROM raw_sessions WHERE tenant=$1 AND session_id = ANY($2) ORDER BY 1`, [TENANT, ids]);
    expect(rows.map((r) => r.session_id)).toEqual([ids[2], ids[1]]);
  });

  test('is stored one time by two requests, and the row names the object of the collector', async () => {
    const id = '44444444-5555-6666-7777-000000000001';
    const { object, body } = await upload(id);
    // The key is not visible to another account, so its request stores no archive and deletes no object.
    expect((await post(otherToken, '', body)).status).toBe(200);
    expect(await rows(OTHER, id)).toEqual([]);

    const answers = await Promise.all([post(token, '', body), post(token, '', body)]);
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    expect(await rows(TENANT, id)).toEqual([{ object_key: object }]);
    expect(objects.has(object)).toBe(true);
  }, 60_000);

  test('is stored by the second request when the storage did not answer the first one', async () => {
    const id = '44444444-5555-6666-7777-000000000002';
    const { object, body } = await upload(id);
    down = true;
    try { expect((await post(token, '', body)).status).toBe(500); } finally { down = false; }
    expect(await rows(TENANT, id)).toEqual([]);
    expect((await post(token, '', body)).status).toBe(200);
    expect(await rows(TENANT, id)).toEqual([{ object_key: object }]);
  }, 60_000);
});
