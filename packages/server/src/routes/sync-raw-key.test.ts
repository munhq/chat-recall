/**
 * The ingest of an archive that the collector put into object storage (services/raw-key.ts).
 * The request holds `raw_key`, and the server reads the object as a stream.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ObjectNotFound, resetObjectStore, setObjectStoreForTests } from '@chat-recall/engine/core/store/object-store.js';
import { afterCommitIdle } from '@chat-recall/engine/core/store/after-commit.js';
import { gunzipContainer } from '@chat-recall/engine/test-support/archive.js';
import { buildRawContainer, gzipContainer, WHOLE_ARCHIVE_MAX_CHARS } from '@chat-recall/engine/transcript/index.js';

const DAY = 24 * 60 * 60 * 1000;
const PIECE = 64 * 1024;
let mtime = 1_760_000_000_000;
let dataDir: string;
let prev: string | undefined;
let app: express.Express;
let token: string;
let next = 0;

/** The bucket. `fail` makes each read end with an error, as a storage that is down does. */
const bucket = { objects: new Map<string, Buffer>(), fail: false, onRead: async () => {} };
const objectStore = {
  bucket: 'archives',
  put: async (key: string, body: Buffer) => { bucket.objects.set(key, body); },
  get: async () => { throw new Error('a whole read of an object'); },
  delete: async (key: string) => { bucket.objects.delete(key); },
  presignPut: (key: string) => `https://bucket.example.com/${key}`,
  getStream: async (key: string) => {
    if (bucket.fail) throw new Error('the storage is down');
    await bucket.onRead();
    const body = bucket.objects.get(key);
    if (!body) throw new ObjectNotFound(key);
    return (async function* () { for (let i = 0; i < body.length; i += PIECE) yield body.subarray(i, i + PIECE); })();
  },
};

const record = (id: number, content: unknown, type = 'user') => JSON.stringify({ type, uuid: `u${id}`, message: { role: type, content } });
const lines = (n: number, pad = '') => Array.from({ length: n }, (_, i) => record(i, i % 2 ? [{ type: 'text', text: `answer ${i} ${pad}` }] : `question ${i} ${pad}`, i % 2 ? 'assistant' : 'user'));
const pack = (id: string, text: string[]) => gzipContainer(buildRawContainer({ tool: 'claude', mtime, files: [{ name: `${id}.jsonl`, bytes: Buffer.from(`${text.join('\n')}\n`) }] }));
const newId = () => `00000000-1111-2222-3333-${String(++next).padStart(12, '0')}`;

/** The answer of a request, after the work that it left behind ended. */
async function post(path: string, body: object) {
  const res = await request(app).post(`/api/sync${path}`).set('authorization', `Bearer ${token}`).send(body);
  await afterCommitIdle();
  return res;
}
const objectOf = (url: string) => url.slice('https://bucket.example.com/'.length);
/** Ask for a key and put the archive into the bucket. */
async function upload(id: string, gz: Buffer, gzSize = gz.length) {
  const res = await post('/raw-upload/keys', { archives: [{ session_id: id, gz_size: gzSize }] });
  expect(res.status).toBe(200);
  const [{ raw_key, url }] = res.body.uploads as Array<{ raw_key: string; url: string }>;
  bucket.objects.set(objectOf(url), gz);
  return raw_key;
}
const conversation = (id: string, extra: object) => ({ session_id: id, tool: 'claude', project_path: '/home/user/code/example', mtime, ...extra });
const sync = (...conversations: object[]) => post('', { conversations });

async function inStore<T>(work: (store: Awaited<ReturnType<typeof import('../imports.js')['createStore']>>) => Promise<T>): Promise<T> {
  const store = await (await import('../imports.js')).createStore();
  try { return await work(store); } finally { await store.close(); }
}
const archive = (id: string) => inStore(async (store) => { const raw = await store.getRawSession(id); return raw && gunzipContainer(raw.gz); });
const view = (id: string) => inStore(async (store) => { const c = await store.getCachedContentStale(id, 'session'); return c && JSON.parse(c.content).messages as Array<{ content: string }>; });

beforeAll(async () => {
  prev = process.env.CHAT_RECALL_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), 'cr-raw-key-'));
  process.env.CHAT_RECALL_DATA_DIR = dataDir;
  setObjectStoreForTests(objectStore as never);
  app = express();
  app.use(express.json({ limit: '32mb' }));
  app.use('/api/sync', (await import('./sync.js')).default);
  const plane = await (await import('../imports.js')).createControlPlane();
  try { token = await plane.mintAgentToken('default', 'laptop'); } finally { await plane.close(); }
});
afterAll(() => {
  resetObjectStore();
  if (prev === undefined) delete process.env.CHAT_RECALL_DATA_DIR; else process.env.CHAT_RECALL_DATA_DIR = prev;
  rmSync(dataDir, { recursive: true, force: true });
});
beforeEach(() => { bucket.objects.clear(); bucket.fail = false; bucket.onRead = async () => {}; mtime += 1000; });

describe('a sync request that names the key of an archive', () => {
  test('stores the same archive and view as an archive in the request', async () => {
    const [byKey, inline] = [newId(), newId()];
    const text = lines(6);
    const key = pack(byKey, text);
    const same = pack(inline, text);
    const res = await sync(
      conversation(byKey, { raw_key: await upload(byKey, key.gz), raw_size: key.size }),
      conversation(inline, { raw_b64: same.gz.toString('base64'), raw_size: same.size }));
    expect(res.status).toBe(200);
    expect(await view(byKey)).toHaveLength(6);
    expect(await view(byKey)).toEqual(await view(inline));
    expect((await archive(byKey))!.files[0].text).toBe((await archive(inline))!.files[0].text);
    // SQLite has the bytes in its row, so the object is not needed.
    expect([...bucket.objects.keys()]).toEqual([]);
  });

  test('reads the archives of one request at the same time', async () => {
    const ids = [newId(), newId(), newId()];
    const conversations: object[] = [];
    for (const id of ids) {
      const { gz, size } = pack(id, lines(4));
      conversations.push(conversation(id, { raw_key: await upload(id, gz), raw_size: size }));
    }
    let reads = 0;
    let all!: () => void;
    const started = new Promise<void>((done) => { all = done; });
    // Each read waits for the last one to start, so reads one after the other never end.
    bucket.onRead = async () => { if (++reads === ids.length) all(); await started; };
    expect((await sync(...conversations)).status).toBe(200);
    expect(reads).toBe(ids.length);
    for (const id of ids) expect(await view(id)).toHaveLength(4);
  });

  test('reads an archive that is too large for one object line by line', async () => {
    const id = newId();
    const { gz, size } = pack(id, lines(500, 'x'.repeat(20_000)));
    expect(size).toBeGreaterThan(WHOLE_ARCHIVE_MAX_CHARS);
    expect((await sync(conversation(id, { raw_key: await upload(id, gz), raw_size: size }))).status).toBe(200);
    expect(await view(id)).toHaveLength(500);
  });

  test('repairs the lines that an old redactor broke', async () => {
    const id = newId();
    const broken = String.raw`{"type":"user","uuid":"broken","message":{"role":"user","content":"curl -H \"Authorization: Bearer [REDACTED:auth-header]" fails"}}`;
    const { gz, size } = pack(id, [...lines(2), broken]);
    expect((await sync(conversation(id, { raw_key: await upload(id, gz), raw_size: size }))).status).toBe(200);
    expect(await view(id)).toHaveLength(3);
    for (const line of (await archive(id))!.files[0].text.trim().split('\n')) JSON.parse(line);
  });

  test('writes nothing when the collector sends it a second time', async () => {
    const id = newId();
    const { gz, size } = pack(id, lines(4));
    const conv = conversation(id, { raw_key: await upload(id, gz), raw_size: size, envelope: { v: 1, messages: [], subagents: [] }, redacted_text: 'the text of an old client' });
    expect((await sync(conv)).status).toBe(200);
    const first = await view(id);
    const again = await sync(conv);
    expect(again.status).toBe(200);
    expect(again.body.conv).toBe(1);
    expect(await view(id)).toEqual(first);
  });

  test('fails when the storage does not answer, and the same request then passes', async () => {
    const id = newId();
    const { gz, size } = pack(id, lines(4));
    const conv = conversation(id, { raw_key: await upload(id, gz), raw_size: size });
    bucket.fail = true;
    expect((await sync(conv)).status).toBe(500);
    expect(await view(id)).toBeNull();
    expect(bucket.objects.size).toBe(1);
    bucket.fail = false;
    expect((await sync(conv)).status).toBe(200);
    expect(await view(id)).toHaveLength(4);
  });

  test('does not read the archive of another session, or one of another size', async () => {
    const [owner, other, cut] = [newId(), newId(), newId()];
    const { gz, size } = pack(owner, lines(4));
    const text = { redacted_text: 'the text of the request' };
    expect((await sync(conversation(other, { raw_key: await upload(owner, gz), raw_size: size, ...text }))).status).toBe(200);
    expect(await archive(other)).toBeNull();
    expect((await sync(conversation(cut, { raw_key: await upload(cut, gz, gz.length + 1), raw_size: size, ...text }))).status).toBe(200);
    expect(await archive(cut)).toBeNull();
    // The session has the text of the request, and no object stays.
    expect((await view(cut))!.map((m) => m.content)).toEqual(['the text of the request']);
    expect(bucket.objects.size).toBe(0);
  });
});

describe('the keys', () => {
  test('are refused for a request that is not correct', async () => {
    for (const body of [{}, { archives: [] }, { archives: [{ session_id: 'a', gz_size: 0 }] }, { archives: [{ session_id: 'a', gz_size: 8 * 1024 * 1024 + 1 }] }, { archives: Array(101).fill({ session_id: 'a', gz_size: 1 }) }]) {
      expect((await post('/raw-upload/keys', body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
    setObjectStoreForTests(null);
    try { expect((await post('/raw-upload/keys', { archives: [{ session_id: 'a', gz_size: 1 }] })).status).toBe(501); } finally { setObjectStoreForTests(objectStore as never); }
  });

  test('of a day ago are removed with the objects that no request read', async () => {
    const { issueRawKeys } = await import('../services/raw-key.js');
    const issue = (tenant: string) => inStore((store) => issueRawKeys(store, objectStore as never, tenant, { archives: [{ session_id: 'old', gz_size: 1 }] }));
    const [{ url }] = (await issue('first')).body.uploads as Array<{ url: string }>;
    bucket.objects.set(objectOf(url), Buffer.from('a'));
    const now = Date.now;
    Date.now = () => now() + DAY + 1000;
    // Each tenant is swept one time in ten minutes, and SQLite has one tenant for all.
    try { await issue('second'); } finally { Date.now = now; }
    expect(bucket.objects.size).toBe(0);
    const left = await inStore((store) => store.kvKeysBefore('raw_key', now() + DAY / 2, 100));
    expect(left).toEqual([]);
  });
});
