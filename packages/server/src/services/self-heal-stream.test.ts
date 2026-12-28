/**
 * The repair by stream (self-heal-stream.ts) gives the view, the search chunks, the
 * diff, the prompt row and the archive that the repair of a whole archive gives.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let dataDir: string;
let prevDataDir: string | undefined;
beforeAll(() => {
  prevDataDir = process.env.CHAT_RECALL_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), 'cr-selfheal-stream-'));
  process.env.CHAT_RECALL_DATA_DIR = dataDir;
});
afterAll(() => {
  if (prevDataDir === undefined) delete process.env.CHAT_RECALL_DATA_DIR; else process.env.CHAT_RECALL_DATA_DIR = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const MTIME = 1760000000000;
const at = (i: number) => new Date(MTIME + i * 1000).toISOString();
const j = (o: unknown) => JSON.stringify(o);
const user = (i: number, content: unknown) => j({ type: 'user', timestamp: at(i), message: { role: 'user', content } });
const assistant = (i: number, content: unknown[]) => j({ type: 'assistant', timestamp: at(i), message: { role: 'assistant', content } });
const turn = (i: number) => [
  user(i, `question ${i}: ${'why '.repeat(i % 40)}`),
  assistant(i, [{ type: 'text', text: `answer ${i}\n\nwe decided to use option ${i}` }]),
  assistant(i, [{ type: 'tool_use', id: `t${i}`, name: i % 5 ? 'Bash' : 'Write', input: i % 5 ? { command: `ls ${i}` } : { file_path: `/home/user/code/example/f${i % 3}.ts`, content: `export const n = ${i};\n` } }]),
  user(i, [{ type: 'tool_result', tool_use_id: `t${i}`, content: `result ${i} ${'out '.repeat(300)}` }]),
];
const BROKEN = String.raw`{"type":"user","timestamp":"2025-10-09T08:53:20.000Z","message":{"role":"user","content":"why does curl -H \"Authorization: Bearer [REDACTED:auth-header]" fail"}}`;
const claudeLines = (n: number) => [
  ...Array.from({ length: n }, (_, i) => turn(i)).flat(),
  j({ type: 'queue-operation', operation: 'enqueue', timestamp: at(n), content: 'a queued prompt' }),
  user(n, 'a queued prompt'), 'a torn li', BROKEN,
].join('\n') + '\n';

const CHATS: Record<string, { tool: string; files: Array<[string, string]> }> = {
  claude: { tool: 'claude', files: [['main.jsonl', claudeLines(700)]] },
  stitched: { tool: 'claude', files: [
    ['main.jsonl', claudeLines(5)],
    ['subagents/agent-explore-1.jsonl', claudeLines(3)],
    ['subagents/agent-explore-1.meta.json', j({ agentType: 'Explore', description: 'look' })],
    ['subagents/agent-acompact-1.jsonl', claudeLines(4)],
    ['subagents/agent-acompact-2.jsonl', claudeLines(2)],
  ] },
  'no-text': { tool: 'claude', files: [['main.jsonl', assistant(1, [{ type: 'tool_use', id: 'x', name: 'Bash', input: { command: 'ls' } }])]] },
  codex: { tool: 'codex', files: [['rollout.jsonl', [
    j({ type: 'event_msg', timestamp: at(1), payload: { type: 'user_message', message: 'hello codex' } }),
    j({ type: 'response_item', timestamp: at(2), payload: { type: 'function_call', name: 'shell', arguments: '{"cmd":"ls"}' } }),
    j({ type: 'response_item', timestamp: at(3), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } }),
  ].join('\n')]] },
  opencode: { tool: 'opencode', files: [['ses.jsonl', [
    j({ kind: 'part', row: { part_data: j({ type: 'text', text: 'hi' }), message_data: j({ role: 'user' }) } }),
    j({ kind: 'part', row: { part_data: j({ type: 'tool', tool: 'bash', state: { input: 1 } }), message_data: j({ role: 'assistant' }) } }),
  ].join('\n')]] },
  agy: { tool: 'agy', files: [['transcript.jsonl', [
    j({ source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: at(1), content: '<USER_REQUEST>fix it</USER_REQUEST>' }),
    j({ source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: at(2), content: 'I look', tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }] }),
    j({ source: 'MODEL', type: 'RUN_COMMAND', created_at: at(3), content: 'a.ts', status: 'DONE' }),
    j({ source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: at(4), content: 'fixed' }),
  ].join('\n')]] },
};

describe('a repair by stream', () => {
  test.each(Object.keys(CHATS))('gives what the repair of the whole archive gives: %s', async (name) => {
    const { createStore, createMetadataCache, buildRawContainer, gzipContainer, readRawContainer } = await import('../imports.js');
    const { healSessionFromArchive } = await import('./self-heal.js');
    const store = await createStore();
    const metaCache = await createMetadataCache();
    const prefix = CHATS[name].tool === 'claude' ? '' : `${CHATS[name].tool}_`;
    const heal = async (id: string, streamMinBytes: number) => {
      const { gz, size } = gzipContainer(buildRawContainer({ tool: CHATS[name].tool as 'claude', mtime: MTIME, files: CHATS[name].files.map(([n, t]) => ({ name: n, bytes: Buffer.from(t) })) }));
      await store.putRawSession(id, CHATS[name].tool, MTIME, gz, size, 'git:github.com/owner/repo', '/home/user/code/example');
      const first = await healSessionFromArchive(store, id, { metaCache, streamMinBytes });
      const second = await healSessionFromArchive(store, id, { metaCache, streamMinBytes });
      // `base` and `lastLine` are the cursor of a view in segments.
      const { base: _base, lastLine: _lastLine, ...view } = JSON.parse((await store.getCachedContentStale(id, 'session'))!.content);
      const plain = (v: unknown) => JSON.parse(JSON.stringify(v ?? null).replaceAll(id, 'ID'));
      return plain({
        first: { ...first, prompts: !!first.prompts }, second: { ...second, prompts: !!second.prompts }, view,
        item: await store.getItem(id, 'session').then((i) => ({ title: i!.title, preview: i!.content_preview, mtime: i!.mtime })),
        chunks: (await store.listChunksByItem('session', id)).sort((a, b) => a.chunk_id.localeCompare(b.chunk_id)),
        diff: (await metaCache.getComputeStale(id, 'diff'))?.data,
        markers: (await metaCache.getComputeStale(id, 'markers'))?.data,
        archive: await readRawContainer((await store.getRawSession(id))!.gz),
      });
    };
    const whole = await heal(`${prefix}whole-${name}`, Infinity);
    const stream = await heal(`${prefix}stream-${name}`, 0);
    expect(stream).toEqual(whole);
    expect(stream.first).toMatchObject({ damaged: true, healed: true, from: 0 });
    expect(stream.second).toMatchObject({ damaged: false, reason: 'healthy' });
    expect(stream.view.messages.length).toBe(stream.first.to);
    await metaCache.close();
    await store.close();
  });

  test('the view is stored in segments, and the next append continues it', async () => {
    const { createStore } = await import('../imports.js');
    const { repairTailId } = await import('@chat-recall/engine/core/store/session-tails.js');
    const store = await createStore();
    const states = await store.getSessionTailStates(['stream-claude', repairTailId('stream-claude')]);
    expect(states.get('stream-claude')!.seq).toBeGreaterThan(1);
    expect(states.has(repairTailId('stream-claude'))).toBe(false);
    await store.close();
  });

  test('a repair that stopped while it wrote the search chunks is made again', async () => {
    const { createStore } = await import('../imports.js');
    const { healSessionFromArchive } = await import('./self-heal.js');
    const store = await createStore();
    const before = await store.countItemChunks('session', 'stream-claude');
    const stops = Object.create(store) as typeof store;
    let writes = 0;
    stops.appendChunksFTS = async (c) => { if (++writes > 1) throw new Error('the worker stopped'); return store.appendChunksFTS(c); };
    await store.kvSet('heal_chunks', 'stream-claude', '1');
    expect(await healSessionFromArchive(stops, 'stream-claude', { streamMinBytes: 0 })).toMatchObject({ reason: 'error' });
    expect(await store.countItemChunks('session', 'stream-claude')).toBeLessThan(before);
    expect(await healSessionFromArchive(store, 'stream-claude', { streamMinBytes: 0 })).toMatchObject({ healed: true });
    expect(await store.countItemChunks('session', 'stream-claude')).toBe(before);
    expect(await healSessionFromArchive(store, 'stream-claude', { streamMinBytes: 0 })).toMatchObject({ reason: 'healthy' });
    await store.close();
  });

  test('an archive that ends too early writes nothing', async () => {
    const { createStore, buildRawContainer, gzipContainer } = await import('../imports.js');
    const { healSessionFromArchive } = await import('./self-heal.js');
    const store = await createStore();
    const { gz, size } = gzipContainer(buildRawContainer({ tool: 'claude', mtime: MTIME, files: [{ name: 'main.jsonl', bytes: Buffer.from(claudeLines(50)) }] }));
    await store.putRawSession('cut', 'claude', MTIME, gz.subarray(0, gz.length - 100), size);
    expect(await healSessionFromArchive(store, 'cut', { streamMinBytes: 0 })).toMatchObject({ healed: false, reason: 'corrupt-archive' });
    expect(await store.getItem('cut', 'session')).toBeNull();
    expect(await store.getCachedContentStale('cut', 'session')).toBeNull();
    await store.close();
  });
});
