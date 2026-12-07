/**
 * A staged rebuild lives in rows of its own (issue #53).
 *
 * On 2026-12-07 a session row held its conversation two times, as `messages`
 * and as a `rebuild` field (53,554,544 bytes). Each append parsed that row and
 * every API pod ended at 512 MiB. Now the head of a rebuild is a segment row of
 * `<session>~r`, each append adds a segment there without a read of the stored
 * envelope, and the final append promotes the rebuild with row moves.
 *
 * Runs against an isolated CHAT_RECALL_DATA_DIR (sqlite driver).
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rebuildTailId, peekEnvelopeTail, INGEST_PARSE_MAX_BYTES } from '@chat-recall/engine/core/store/session-tails.js';

let dataDir: string;
let prevDataDir: string | undefined;

beforeAll(() => {
  prevDataDir = process.env.CHAT_RECALL_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), 'cr-rebuild-test-'));
  process.env.CHAT_RECALL_DATA_DIR = dataDir;
});

afterAll(() => {
  if (prevDataDir === undefined) delete process.env.CHAT_RECALL_DATA_DIR;
  else process.env.CHAT_RECALL_DATA_DIR = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const MTIME = 1750200000000;
const msgs = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({
  line: from + i, role: (from + i) % 2 ? 'user' : 'assistant', content: `message ${from + i} zebrafjord`,
}));

async function harness() {
  const { createControlPlane, createStore } = await import('../imports.js');
  const syncRouter = (await import('./sync.js')).default;
  const app = express();
  app.use(express.json({ limit: '32mb' }));
  app.use('/api/sync', syncRouter);
  const cp = await createControlPlane();
  const token = await cp.mintAgentToken('default', 'rebuild-test');
  await cp.close();
  const post = (body: unknown) => request(app).post('/api/sync').set('authorization', `Bearer ${token}`).send(body as object);
  return { createStore, post };
}

const full = (session: string, from: number, n: number, o: number, extra: Record<string, unknown> = {}) => ({
  session_id: session, tool: 'claude', project_path: '/tmp/rebuild', mtime: MTIME,
  first_prompt: 'message 1 zebrafjord', from_offset: o,
  envelope: { v: 6, messages: msgs(from, n), subagents: [] }, ...extra,
});
const append = (session: string, baseOffset: number, fromOffset: number, baseLine: number, tail: ReturnType<typeof msgs>, final?: boolean) => ({
  session_id: session, tool: 'claude', project_path: '/tmp/rebuild', mtime: MTIME + fromOffset, append: true,
  base_offset: baseOffset, from_offset: fromOffset, base_line: baseLine,
  envelope: { v: 6, messages: tail.map((m, i) => ({ ...m, line: i + 1 })), subagents: [] },
  ...(final === undefined ? {} : { final }),
});

describe('a staged rebuild in rows of its own', () => {
  const S = 'a0a0a0a0-1111-4222-8333-000000000001';

  test('a chunked head that holds fewer messages is staged as rows of <session>~r, and the stored copy stays', async () => {
    const { createStore, post } = await harness();
    // The stored copy: 10 messages with a gap at 5 and 6, synced through 2000.
    const gapped = { ...full(S, 1, 10, 2000), envelope: { v: 6, messages: [...msgs(1, 4), ...msgs(7, 4)], subagents: [] } };
    expect((await post({ conversations: [gapped] })).status).toBe(200);
    const staged = await post({ conversations: [full(S, 1, 3, 600, { chunk_head: true })] });
    expect(staged.body.rebuild_staged).toEqual([S]);
    const store = await createStore();
    expect((await store.getSessionTailStates([rebuildTailId(S)])).get(rebuildTailId(S))).toMatchObject({ seq: 1, o: 600, lastLine: 3 });
    const stored = JSON.parse((await store.getCachedContentStale(S, 'session'))!.content);
    expect(stored.messages.length).toBe(8);
    expect(stored.rebuild).toBeUndefined();
    await store.close();
  }, 30_000);

  test('an append that starts where the rebuild ends adds a segment and does not read the stored envelope', async () => {
    const { createStore, post } = await harness();
    // A stored envelope that no parser can read: the old path parsed it and asked for a full sync.
    const store0 = await createStore();
    const before = (await store0.getCachedContentStale(S, 'session'))!;
    await store0.setCachedContent(S, 'session', before.mtime, '{"v":6,"messages":[{"line":1,');
    await store0.close();
    const res = await post({ conversations: [append(S, 600, 1400, 3, msgs(4, 4), false)] });
    expect(res.status).toBe(200);
    expect(res.body.full_resync_needed ?? []).toEqual([]);
    const store = await createStore();
    expect((await store.getSessionTailStates([rebuildTailId(S)])).get(rebuildTailId(S))).toMatchObject({ o: 1400, lastLine: 7 });
    expect((await store.getCachedContentStale(S, 'session'))!.content).toBe('{"v":6,"messages":[{"line":1,');
    await store.close();
  });

  test('the final append promotes the rebuild: the session holds every message, and its end can be read with no parse', async () => {
    const { createStore, post } = await harness();
    const res = await post({ conversations: [append(S, 1400, 2000, 7, msgs(8, 3), true)] });
    expect(res.status).toBe(200);
    expect(res.body.full_resync_needed ?? []).toEqual([]);
    const store = await createStore();
    const rebuilt = JSON.parse((await store.getCachedContentStale(S, 'session'))!.content);
    expect(rebuilt.messages.map((m: { line: number }) => m.line)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(rebuilt.o).toBe(2000);
    expect((await store.getSessionTailStates([rebuildTailId(S)])).has(rebuildTailId(S))).toBe(false);
    // The next live append continues the promoted session as a segment.
    expect((await store.getSessionTailStates([S])).get(S)).toMatchObject({ o: 2000, lastLine: 10 });
    await store.close();
    const next = await post({ conversations: [append(S, 2000, 2300, 10, msgs(11, 1))] });
    expect(next.body.full_resync_needed ?? []).toEqual([]);
  });
});

describe('a row that holds its rebuild in a field (written before issue #53)', () => {
  const L = 'b1b1b1b1-1111-4222-8333-000000000002';

  test('the field is cut off, and the append of that rebuild asks for a full sync', async () => {
    const { createStore, post } = await harness();
    expect((await post({ conversations: [full(L, 1, 6, 3000)] })).status).toBe(200);
    const store0 = await createStore();
    const legacy = JSON.stringify({
      v: 6, messages: msgs(1, 6), subagents: [], o: 3000,
      rebuild: { v: 6, messages: msgs(1, 4), subagents: [], o: 2500 },
    });
    await store0.setCachedContent(L, 'session', MTIME, legacy);
    // Empty the segment rows the full sync wrote, so the append must seed from the row.
    await store0.close();
    const s1 = await createStore();
    for (const seq of [0, 1, 2]) await s1.setCachedContent(`${L}#${String(seq).padStart(10, '0')}`, 'session_tail', 0, '');
    await s1.close();

    const res = await post({ conversations: [append(L, 2500, 2800, 4, msgs(5, 1))] });
    expect(res.body.full_resync_needed).toEqual([L]);
    const store = await createStore();
    const row = (await store.getCachedContentStale(L, 'session'))!.content;
    expect(JSON.parse(row).rebuild).toBeUndefined();
    expect(JSON.parse(row).messages.length).toBe(6);
    expect(peekEnvelopeTail(row)).toEqual({ o: 3000, lastLine: 6 });
    await store.close();
  });
});

describe('the parse limit of the ingest', () => {
  const B = 'c2c2c2c2-1111-4222-8333-000000000003';

  test('an append with no tail state to a row above INGEST_PARSE_MAX_BYTES asks for a full sync and writes nothing', async () => {
    const { createStore, post } = await harness();
    expect((await post({ conversations: [full(B, 1, 2, 500)] })).status).toBe(200);
    // A row whose end is not an envelope end (no seed), and larger than the limit.
    const big = JSON.stringify({ v: 6, messages: [{ line: 1, role: 'user', content: 'x'.repeat(INGEST_PARSE_MAX_BYTES) }], o: 500, note: 1 });
    const store0 = await createStore();
    await store0.setCachedContent(B, 'session', MTIME, big);
    for (const seq of [0, 1]) await store0.setCachedContent(`${B}#${String(seq).padStart(10, '0')}`, 'session_tail', 0, '');
    await store0.close();
    const res = await post({ conversations: [append(B, 500, 700, 1, msgs(2, 1))] });
    expect(res.body.full_resync_needed).toEqual([B]);
    const store = await createStore();
    expect((await store.getCachedContentStale(B, 'session'))!.content.length).toBe(big.length);
    await store.close();
  });
});

describe('a rebuild whose head cannot be read', () => {
  const H = 'd3d3d3d3-1111-4222-8333-000000000004';

  test('the final append drops the rebuild and asks for a full sync, and the stored copy stays', async () => {
    const { createStore, post } = await harness();
    expect((await post({ conversations: [full(H, 1, 10, 2000)] })).status).toBe(200);
    expect((await post({ conversations: [full(H, 1, 3, 600, { chunk_head: true })] })).body.rebuild_staged).toEqual([H]);
    const store0 = await createStore();
    // The head row names a body that cannot be read (on 2026-12-07: its object was deleted).
    await store0.setCachedContent(`${rebuildTailId(H)}#0000000000`, 'session_tail', MTIME, 'not an envelope');
    await store0.close();
    const res = await post({ conversations: [append(H, 600, 2000, 3, msgs(4, 7), true)] });
    expect(res.status).toBe(200);
    expect(res.body.full_resync_needed).toEqual([H]);
    const store = await createStore();
    expect((await store.getSessionTailStates([rebuildTailId(H)])).has(rebuildTailId(H))).toBe(false);
    expect(JSON.parse((await store.getCachedContentStale(H, 'session'))!.content).messages.length).toBe(10);
    await store.close();
  });
});
