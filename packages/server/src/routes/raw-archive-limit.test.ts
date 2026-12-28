/**
 * An archive above WHOLE_ARCHIVE_MAX_CHARS goes through each path as a stream.
 *
 * To unpack an archive whole, a pod with 512 MiB holds its text, the parsed container
 * and the parsed transcript at one time. The repair, the ingest and the two archive
 * routes read one line of it at a time.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipContainer } from '@chat-recall/engine/test-support/archive.js';

const ID = '00000000-1111-2222-3333-666666666666';
const MTIME = 1_760_000_000_000;
let dataDir: string;
let prev: string | undefined;
let app: express.Express;
let token: string;

const record = (id: number, content: unknown, type = 'user') => JSON.stringify({ type, uuid: `u${id}`, message: { role: type, content } });
/** Records `from` to `to`: a question, an answer and a tool call with a large input. */
const records = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => {
  const n = from + i;
  return n % 3 === 0 ? record(n, `question ${n}`)
    : record(n, n % 3 === 1 ? [{ type: 'text', text: `answer ${n}` }] : [{ type: 'tool_use', id: `t${n}`, name: 'Bash', input: { command: `echo ${n} ${'x'.repeat(20_000)}` } }], 'assistant');
});
const BROKEN = String.raw`{"type":"user","uuid":"broken","message":{"role":"user","content":"curl -H \"Authorization: Bearer [REDACTED:auth-header]" fails"}}`;

async function send(lines: string[], mtime: number, extra: Array<{ name: string; bytes: Buffer }> = []) {
  const { buildRawContainer, gzipContainer, WHOLE_ARCHIVE_MAX_CHARS } = { ...await import('../imports.js'), ...await import('@chat-recall/engine/transcript/index.js') };
  const { gz, size } = gzipContainer(buildRawContainer({ tool: 'claude', mtime, files: [{ name: `${ID}.jsonl`, bytes: Buffer.from(`${lines.join('\n')}\n`) }, ...extra] }));
  expect(size).toBeGreaterThan(WHOLE_ARCHIVE_MAX_CHARS);
  const res = await request(app).post('/api/sync').set('authorization', `Bearer ${token}`)
    .send({ conversations: [{ session_id: ID, tool: 'claude', project_path: '/home/user/code/example', mtime, raw_b64: gz.toString('base64'), raw_size: size }] });
  expect(res.status).toBe(200);
}

async function inStore<T>(work: (store: Awaited<ReturnType<typeof import('../imports.js')['createStore']>>) => Promise<T>): Promise<T> {
  const store = await (await import('../imports.js')).createStore();
  try { return await work(store); } finally { await store.close(); }
}
const archive = () => inStore(async (store) => gunzipContainer((await store.getRawSession(ID))!.gz));
const view = () => inStore(async (store) => JSON.parse((await store.getCachedContentStale(ID, 'session'))!.content));

beforeAll(async () => {
  prev = process.env.CHAT_RECALL_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), 'cr-raw-limit-'));
  process.env.CHAT_RECALL_DATA_DIR = dataDir;
  app = express();
  app.use(express.json({ limit: '32mb' }));
  app.use('/api/sync', (await import('./sync.js')).default);
  app.use('/api/conversations', (await import('./conversations.js')).default);
  app.use('/api/status', (await import('./status.js')).default);
  const plane = await (await import('../imports.js')).createControlPlane();
  try { token = await plane.mintAgentToken('default', 'laptop'); } finally { await plane.close(); }
});
afterAll(() => {
  if (prev === undefined) delete process.env.CHAT_RECALL_DATA_DIR; else process.env.CHAT_RECALL_DATA_DIR = prev;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('an archive that is too large to read as one object', () => {
  test('the ingest stores it repaired, with its view and its subagent', async () => {
    await send([...records(0, 1500), BROKEN], MTIME, [{ name: 'subagents/agent-explore-1.jsonl', bytes: Buffer.from(record(0, 'look for the map')) }]);
    const stored = (await archive()).files[0].text.trimEnd().split('\n');
    expect(stored).toHaveLength(1501);
    for (const line of stored) expect(() => JSON.parse(line)).not.toThrow();
    const { messages, subagents } = await view();
    expect(messages).toHaveLength(1501);
    expect(messages[0].content).toBe('question 0');
    expect(messages.at(-1).content).toBe('curl -H "Authorization: Bearer [REDACTED:auth-header]" fails');
    expect(subagents).toMatchObject([{ kind: 'explore', messageCount: 1 }]);
  });

  test('a smaller part from another device adds the records that the archive lacks', async () => {
    await send(records(600, 1900), MTIME + 1000);
    const { files, mtime } = await archive();
    const ids = files[0].text.trimEnd().split('\n').map((l) => JSON.parse(l).uuid);
    expect(ids).toEqual([...Array.from({ length: 1500 }, (_, i) => `u${i}`), 'broken', ...Array.from({ length: 400 }, (_, i) => `u${1500 + i}`)]);
    expect(files[1].name).toBe('subagents/agent-explore-1.jsonl');
    expect(mtime).toBe(MTIME + 1000);
    // The view stays whole: the shrink guard keeps the larger one, and the repair adds the new records.
    expect((await view()).messages).toHaveLength(1501);
    const { healSessionFromArchive } = await import('../services/self-heal.js');
    expect(await inStore((store) => healSessionFromArchive(store, ID))).toMatchObject({ healed: true, from: 1501, to: 1901 });
  });

  test('GET /raw-archive gives its messages and its exact bytes', async () => {
    const r = await request(app).get(`/api/conversations/${ID}/raw-archive`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ sessionId: ID, tool: 'claude', messages: 1901 });
    expect(r.body.capturedAt).toBeGreaterThan(0);
    const gz = await inStore(async (store) => (await store.getRawSession(ID))!.gz);
    expect(Buffer.from(r.body.gzB64, 'base64').equals(gz)).toBe(true);
    const count = await request(app).get(`/api/conversations/${ID}/raw-archive?count=1`);
    expect(count.body).toMatchObject({ messages: 1901 });
    expect(count.body.gzB64).toBeUndefined();
  });

  test('the records listing gives each record', async () => {
    const r = await request(app).get(`/api/status/archives/${ID}/records`);
    expect(r.status).toBe(200);
    expect(r.body.count).toBe(1901);
    expect(new Set(r.body.records).has('broken')).toBe(true);
    expect((await request(app).get('/api/status/archives/no-such-session/records')).status).toBe(404);
  });
});
