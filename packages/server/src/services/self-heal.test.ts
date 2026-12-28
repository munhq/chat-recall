/**
 * Self-heal unit test: a session whose raw archive is FULL but whose rendered
 * view (content_cache envelope + FTS chunks) was truncated must heal back to
 * the full message count from its own archive — and a healthy session must be
 * left untouched (heal only ever grows).
 */
import { gunzipContainer } from '@chat-recall/engine/test-support/archive.js';
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let dataDir: string;
let prevDataDir: string | undefined;

beforeAll(() => {
  prevDataDir = process.env.CHAT_RECALL_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), 'cr-selfheal-'));
  process.env.CHAT_RECALL_DATA_DIR = dataDir;
});
afterAll(() => {
  if (prevDataDir === undefined) delete process.env.CHAT_RECALL_DATA_DIR;
  else process.env.CHAT_RECALL_DATA_DIR = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

// A claude JSONL transcript of N user/assistant messages.
function jsonl(n: number): string {
  return Array.from({ length: n }, (_, i) =>
    JSON.stringify({ type: i % 2 ? 'assistant' : 'user', uuid: `u${i}`, parentUuid: i ? `u${i - 1}` : null, message: { role: i % 2 ? 'assistant' : 'user', content: `message ${i} zorptext` } }),
  ).join('\n') + '\n';
}

describe('healSessionFromArchive', () => {
  test('rebuilds a truncated view from the full raw archive; leaves a healthy one alone', async () => {
    const { createStore, buildRawContainer, gzipContainer, parseTranscriptFromContainer, TRANSCRIPT_VERSION } = await import('../imports.js');
    const { healSessionFromArchive } = await import('./self-heal.js');

    const store = await createStore();
    const id = 'heal-0001';
    const mtime = 1760000000000;

    // Full archive. The exact parsed count is whatever the canonical parser
    // yields from these bytes — assert against THAT, not a guess.
    const container = buildRawContainer({ tool: 'claude', mtime, files: [{ name: `${id}.jsonl`, bytes: Buffer.from(jsonl(40), 'utf-8') }] });
    const expectedFull = parseTranscriptFromContainer(container).messages.length;
    expect(expectedFull).toBeGreaterThan(3); // sanity: archive is fuller than the damaged stub
    const { gz, size } = gzipContainer(container);
    await store.putRawSession(id, 'claude', mtime, gz, size);

    // Metadata row (head-derived; survives truncation).
    await store.setItem({
      id, sourceType: 'session', title: 'message 0 zorptext', projectPath: '/tmp/heal',
      projectId: 'ws:heal', contentPreview: 'message 0', filePath: '', mtime,
      extra: { tool: 'claude', synced: true },
    } as Parameters<typeof store.setItem>[0]);

    // DAMAGED view: envelope with only 3 messages (a resume-truncated sync).
    await store.setCachedContent(id, 'session', mtime, JSON.stringify({
      v: TRANSCRIPT_VERSION, messages: Array.from({ length: 3 }, (_, i) => ({ line: i + 1, role: 'user', content: `stub ${i}` })), subagents: [], o: 0,
    }));

    // Heal it.
    const r = await healSessionFromArchive(store, id);
    expect(r.healed).toBe(true);
    expect(r.from).toBe(3);
    expect(r.to).toBe(expectedFull);

    // Envelope now full.
    const healed = JSON.parse((await store.getCachedContentStale(id, 'session'))!.content);
    expect(healed.messages).toHaveLength(expectedFull);

    // Search now finds it (chunks rebuilt).
    const hits = await store.searchFTS('zorptext', { topK: 5 });
    expect(hits.some((h) => h.itemId === id)).toBe(true);

    // Idempotent: a second heal is a no-op (already full, only-ever-grow).
    const again = await healSessionFromArchive(store, id);
    expect(again.healed).toBe(false);
    expect(again.reason).toBe('healthy');

    // No archive → nothing to heal (candidate for client recheck, not an error).
    const none = await healSessionFromArchive(store, 'does-not-exist');
    expect(none.healed).toBe(false);
    expect(none.reason).toBe('no-archive');

    await store.close();
  });

  test('dry-run detects damage but writes nothing', async () => {
    const { createStore, buildRawContainer, gzipContainer, parseTranscriptFromContainer, TRANSCRIPT_VERSION } = await import('../imports.js');
    const { healSessionFromArchive } = await import('./self-heal.js');
    const store = await createStore();
    const id = 'heal-dry-1';
    const mtime = 1760000100000;
    const container = buildRawContainer({ tool: 'claude', mtime, files: [{ name: `${id}.jsonl`, bytes: Buffer.from(jsonl(30), 'utf-8') }] });
    const full = parseTranscriptFromContainer(container).messages.length;
    const { gz, size } = gzipContainer(container);
    await store.putRawSession(id, 'claude', mtime, gz, size);
    await store.setCachedContent(id, 'session', mtime, JSON.stringify({ v: TRANSCRIPT_VERSION, messages: [{ line: 1, role: 'user', content: 'stub' }], subagents: [], o: 0 }));

    const dry = await healSessionFromArchive(store, id, { dryRun: true });
    expect(dry.damaged).toBe(true);
    expect(dry.healed).toBe(false);
    expect(dry.to).toBe(full);
    // Envelope untouched by the dry run.
    expect(JSON.parse((await store.getCachedContentStale(id, 'session'))!.content).messages).toHaveLength(1);
    await store.close();
  });

  test('recreates a hard-deleted metadata row from the archive, with grouping from raw_sessions', async () => {
    const { createStore, buildRawContainer, gzipContainer } = await import('../imports.js');
    const { healSessionFromArchive } = await import('./self-heal.js');
    const store = await createStore();
    const id = 'heal-regroup-1';
    const mtime = 1760000300000;
    const container = buildRawContainer({ tool: 'claude', mtime, files: [{ name: `${id}.jsonl`, bytes: Buffer.from(jsonl(20), 'utf-8') }] });
    const { gz, size } = gzipContainer(container);
    // Archive carries the project identity; NO metadata/chunks/envelope exist
    // (simulates a hard-deleted item whose raw archive survived — the incident).
    await store.putRawSession(id, 'claude', mtime, gz, size, 'git:github.com/o/repo', '/home/u/repo');
    expect(await store.getItem(id, 'session')).toBeNull();

    const r = await healSessionFromArchive(store, id);
    expect(r.healed).toBe(true);

    // Metadata row is back — grouped from the archive's own stored project id,
    // no client, no manual patch.
    const item = await store.getItem(id, 'session');
    expect(item).not.toBeNull();
    expect(item!.project_id).toBe('git:github.com/o/repo');
    // And searchable again (chunks rebuilt).
    const hits = await store.searchFTS('zorptext', { topK: 5 });
    expect(hits.some((h) => h.itemId === id)).toBe(true);
    await store.close();
  });

  test('a deleted session is never rebuilt, and the sweep purges what its delete left', async () => {
    const { createStore, buildRawContainer, gzipContainer } = await import('../imports.js');
    const { healSessionFromArchive, selfHealTenant } = await import('./self-heal.js');
    const store = await createStore();
    const id = 'heal-deleted-1';
    const mtime = 1760000350000;
    const container = buildRawContainer({ tool: 'claude', mtime, files: [{ name: `${id}.jsonl`, bytes: Buffer.from(jsonl(20), 'utf-8') }] });
    const { gz, size } = gzipContainer(container);
    // The user deleted the session, and its archive survived the purge.
    await store.putRawSession(id, 'claude', mtime, gz, size, 'git:github.com/o/repo', '/home/user/code/example');
    await store.addTombstone(id);

    const r = await healSessionFromArchive(store, id);
    expect(r).toMatchObject({ healed: false, damaged: false, reason: 'deleted' });
    expect(await store.getItem(id, 'session')).toBeNull();

    const sweep = await selfHealTenant(store);
    expect(sweep.deletedPurged).toBe(1);
    expect(await store.getItem(id, 'session')).toBeNull();
    expect(await store.getRawSession(id)).toBeNull();
    expect(await store.tombstonedWithRemains(10)).toEqual([]);
    await store.close();
  });

  test('recheck: a session with an envelope but no archive is enqueued for client recheck', async () => {
    const { createStore, TRANSCRIPT_VERSION } = await import('../imports.js');
    const { selfHealTenant } = await import('./self-heal.js');
    const store = await createStore();
    const id = 'recheck-1';
    const mtime = 1760000200000;
    // Envelope present, NO raw archive → server can't self-heal → client recheck.
    await store.setItem({ id, sourceType: 'session', title: 't', projectPath: '/tmp/r', contentPreview: 'c', filePath: '', mtime, extra: { tool: 'claude' } } as Parameters<typeof store.setItem>[0]);
    await store.setCachedContent(id, 'session', mtime, JSON.stringify({ v: TRANSCRIPT_VERSION, messages: [{ line: 1, role: 'user', content: 'thin' }], subagents: [], o: 0 }));

    const r = await selfHealTenant(store, { sinceMs: 0, dryRun: false });
    expect(r.recheckEnqueued).toBeGreaterThanOrEqual(1);
    const pending = await store.listPendingSyncIntents(undefined, 100);
    expect(pending.some((p) => p.kind === 'recheck_session' && p.name === id)).toBe(true);

    // Idempotent: a second sweep doesn't double-enqueue (dedup vs pending).
    const r2 = await selfHealTenant(store, { sinceMs: 0, dryRun: false });
    expect(r2.recheckEnqueued).toBe(0);

    // Answered: the client acked the recheck. The session still has no archive
    // (the client omits the archive of a large session), and the sweep must not
    // ask the same question again every hour.
    const intent = (await store.listPendingSyncIntents(undefined, 100)).find((p) => p.kind === 'recheck_session' && p.name === id)!;
    await store.ackSyncIntent(intent.id, 'done', JSON.stringify({ status: 'already-full' }));
    const r3 = await selfHealTenant(store, { sinceMs: 0, dryRun: false });
    expect(r3.recheckEnqueued).toBe(0);

    // The transcript changed after the answer, so the question is new.
    await store.setCachedContent(id, 'session', Date.now() + 60_000, JSON.stringify({ v: TRANSCRIPT_VERSION, messages: [{ line: 1, role: 'user', content: 'thin' }], subagents: [], o: 0 }));
    const r4 = await selfHealTenant(store, { sinceMs: 0, dryRun: false });
    expect(r4.recheckEnqueued).toBe(1);
    await store.close();
  });

  test('a pending intent older than the TTL expires; a fresh one stays pending', async () => {
    const { createStore } = await import('../imports.js');
    const store = await createStore();
    const old = await store.enqueueSyncIntent({ kind: 'copy', artifact_type: 'skill', name: 'old-one', from_tool: 'claude', to_tool: 'codex' });
    const cutoff = Date.now() + 1;
    await new Promise((r) => setTimeout(r, 5));
    const fresh = await store.enqueueSyncIntent({ kind: 'copy', artifact_type: 'skill', name: 'fresh-one', from_tool: 'claude', to_tool: 'codex' });
    // Earlier tests in this file leave their own pending intents behind.
    expect(await store.expireStaleSyncIntents(cutoff)).toBeGreaterThanOrEqual(1);
    const pending = (await store.listPendingSyncIntents(undefined, 100)).map((p) => p.id);
    expect(pending).toContain(fresh);
    expect(pending).not.toContain(old);
    expect(await store.expireStaleSyncIntents(cutoff)).toBe(0);
    await store.close();
  });

  // A session synced before MARKERS_VERSION 2: its prompt row and its view
  // were parsed by a reader that took harness text for the person's prompts
  // and did not read queued_command attachments. The archive holds the same
  // messages, so only a version check can find it.
  test('rebuilds a prompt row written before version 2, and the view with it', async () => {
    const { createStore, createMetadataCache, buildRawContainer, gzipContainer, TRANSCRIPT_VERSION } = await import('../imports.js');
    const { healSessionFromArchive } = await import('./self-heal.js');
    const { MARKERS_VERSION } = await import('@chat-recall/engine/core/session-sentiment.js');
    const store = await createStore();
    const metaCache = await createMetadataCache();
    const id = 'heal-prompts-1';
    const mtime = 1760000400000;
    const person = 'please fix the login redirect loop quorbly';
    const queued = 'also check the logout path while you are there';
    const notice = '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>';
    const lines = [
      { type: 'user', uuid: 'p1', timestamp: '2026-09-01T10:00:00.000Z', origin: { kind: 'human' }, message: { role: 'user', content: person } },
      { type: 'assistant', uuid: 'a1', parentUuid: 'p1', timestamp: '2026-09-01T10:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'on it' }] } },
      { type: 'attachment', uuid: 'q1', parentUuid: 'a1', timestamp: '2026-09-01T10:00:09.000Z', attachment: { type: 'queued_command', prompt: queued } },
      { type: 'user', uuid: 'n1', parentUuid: 'q1', timestamp: '2026-09-01T10:00:20.000Z', origin: { kind: 'task-notification' }, message: { role: 'user', content: notice } },
      { type: 'assistant', uuid: 'a2', parentUuid: 'n1', timestamp: '2026-09-01T10:00:25.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n';
    const container = buildRawContainer({ tool: 'claude', mtime, files: [{ name: `${id}.jsonl`, bytes: Buffer.from(lines, 'utf-8') }] });
    const { gz, size } = gzipContainer(container);
    await store.putRawSession(id, 'claude', mtime, gz, size);
    await store.setItem({
      id, sourceType: 'session', title: person, projectPath: '/home/user/code/example',
      contentPreview: person, filePath: '', mtime, extra: { tool: 'claude', synced: true },
    } as Parameters<typeof store.setItem>[0]);

    // The view the old reader stored: the notification reads as a prompt, and
    // the queued prompt is absent. It has as many messages as the archive
    // parses to, so the truncation check alone calls it healthy.
    const { parseTranscriptFromContainer } = await import('../imports.js');
    const current = parseTranscriptFromContainer(container).messages;
    const oldView = current.map(({ origin: _origin, ...m }) => m);
    await store.setCachedContent(id, 'session', mtime, JSON.stringify({ v: TRANSCRIPT_VERSION, messages: oldView, subagents: [], o: 777 }));
    await metaCache.setCompute(id, 'markers', mtime, {
      sessionId: id,
      prompts: [{ line: 1, ts: 0, text: person }, { line: 4, ts: 0, text: notice }],
      summary: {},
    });

    const dry = await healSessionFromArchive(store, id, { dryRun: true, metaCache });
    expect(dry).toMatchObject({ damaged: true, healed: false, prompts: true });

    const r = await healSessionFromArchive(store, id, { metaCache });
    expect(r).toMatchObject({ damaged: true, healed: true, prompts: true });

    const row = (await metaCache.getComputeStale<{ v: number; prompts: Array<{ text: string }> }>(id, 'markers'))!.data;
    expect(row.v).toBe(MARKERS_VERSION);
    expect(row.prompts.map((p) => p.text)).toEqual([person, queued]);

    const env = JSON.parse((await store.getCachedContentStale(id, 'session'))!.content);
    expect(env.o).toBe(777);
    expect(env.messages.find((m: { content?: string }) => m.content === notice).origin).toBe('task-notification');

    const chunks = await store.listChunksByItem('session', id);
    expect(chunks.some((c) => c.chunk_type === 'harness' && c.text.includes('task-notification'))).toBe(true);
    expect(chunks.some((c) => c.chunk_type.startsWith('user') && c.text.includes('task-notification'))).toBe(false);

    // Idempotent: the row is current now.
    const again = await healSessionFromArchive(store, id, { metaCache });
    expect(again).toMatchObject({ healed: false, reason: 'healthy' });

    await metaCache.close();
    await store.close();
  });

  // A pre-0.7.12 redactor took the backslash of `\"` after a marker, the line
  // stopped parsing, and every reader dropped that prompt.
  test('repairs archive lines an older redactor broke, and rebuilds the view and prompts from them', async () => {
    const { createStore, createMetadataCache, buildRawContainer, gzipContainer, parseTranscriptFromContainer, TRANSCRIPT_VERSION } = await import('../imports.js');
    const { healSessionFromArchive } = await import('./self-heal.js');
    const store = await createStore();
    const metaCache = await createMetadataCache();
    const id = 'heal-repair-1';
    const mtime = 1760000600000;
    const rec = (o: Record<string, unknown>) => JSON.stringify(o);
    const first = rec({ type: 'user', uuid: 'p1', timestamp: '2026-09-01T10:00:00.000Z', message: { role: 'user', content: 'deploy the gateway please' } });
    const reply = rec({ type: 'assistant', uuid: 'a1', parentUuid: 'p1', timestamp: '2026-09-01T10:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'deployed' }] } });
    const broken = String.raw`{"type":"user","uuid":"p2","parentUuid":"a1","timestamp":"2026-09-01T10:01:00.000Z","message":{"role":"user","content":"why does curl -H \"Authorization: Bearer [REDACTED:auth-header]" fail"}}`;
    const container = buildRawContainer({ tool: 'claude', mtime, files: [{ name: `${id}.jsonl`, bytes: Buffer.from([first, reply, broken].join('\n') + '\n', 'utf-8') }] });
    const { gz, size } = gzipContainer(container);
    await store.putRawSession(id, 'claude', mtime, gz, size);
    await store.setItem({
      id, sourceType: 'session', title: 'deploy the gateway please', projectPath: '/home/user/code/example',
      contentPreview: 'deploy the gateway please', filePath: '', mtime, extra: { tool: 'claude', synced: true },
    } as Parameters<typeof store.setItem>[0]);
    // The view and the prompt row as the ingest built them: without the prompt.
    const view = parseTranscriptFromContainer(container).messages;
    expect(view).toHaveLength(2);
    await store.setCachedContent(id, 'session', mtime, JSON.stringify({ v: TRANSCRIPT_VERSION, messages: view, subagents: [], o: 0 }));
    await metaCache.setCompute(id, 'markers', mtime, { v: 3, sessionId: id, prompts: [{ line: 1, ts: 0, text: 'deploy the gateway please' }], summary: {} });

    const r = await healSessionFromArchive(store, id, { metaCache });
    expect(r).toMatchObject({ healed: true, from: 2, to: 3 });

    const lost = 'why does curl -H "Authorization: Bearer [REDACTED:auth-header]" fail';
    const env = JSON.parse((await store.getCachedContentStale(id, 'session'))!.content);
    expect(env.messages.map((m: { content?: string }) => m.content)).toContain(lost);
    const row = (await metaCache.getComputeStale<{ prompts: Array<{ text: string }> }>(id, 'markers'))!.data;
    expect(row.prompts.map((p) => p.text)).toEqual(['deploy the gateway please', lost]);
    const archived = gunzipContainer((await store.getRawSession(id))!.gz)!;
    for (const l of archived.files[0].text.split('\n').filter(Boolean)) expect(() => JSON.parse(l)).not.toThrow();

    expect(await healSessionFromArchive(store, id, { metaCache })).toMatchObject({ healed: false, reason: 'healthy' });
    await metaCache.close();
    await store.close();
  });

  // The worker ran out of heap after the repair and before the write, so every
  // sweep met the same archive with the same broken line, 138 times.
  test('the repaired archive is written before the view, so a failure after the repair does not repeat it', async () => {
    const { createStore, buildRawContainer, gzipContainer } = await import('../imports.js');
    const { healSessionFromArchive } = await import('./self-heal.js');
    const store = await createStore();
    const id = 'heal-repair-first';
    const mtime = 1760000700000;
    const first = JSON.stringify({ type: 'user', uuid: 'p1', message: { role: 'user', content: 'deploy the gateway please' } });
    const broken = String.raw`{"type":"user","uuid":"p2","parentUuid":"p1","message":{"role":"user","content":"why does curl -H \"Authorization: Bearer [REDACTED:auth-header]" fail"}}`;
    const { gz, size } = gzipContainer(buildRawContainer({ tool: 'claude', mtime, files: [{ name: `${id}.jsonl`, bytes: Buffer.from(first + '\n' + broken + '\n') }] }));
    await store.putRawSession(id, 'claude', mtime, gz, size);
    await store.setItem({
      id, sourceType: 'session', title: 'deploy', projectPath: '/home/user/code/example',
      contentPreview: 'deploy', filePath: '', mtime, extra: { tool: 'claude', synced: true },
    } as Parameters<typeof store.setItem>[0]);

    const failing = Object.create(store) as typeof store;
    failing.setCachedContent = async () => { throw new Error('out of heap'); };
    expect(await healSessionFromArchive(failing, id)).toMatchObject({ healed: false, reason: 'error' });

    const archived = gunzipContainer((await store.getRawSession(id))!.gz)!;
    for (const l of archived.files[0].text.split('\n').filter(Boolean)) expect(() => JSON.parse(l)).not.toThrow();
    await store.close();
  });

  test('a capped audit skips a large archive by its listed size and does not download it', async () => {
    const { createStore, RAW_PARSE_MAX_BYTES } = await import('../imports.js');
    const { selfHealTenant } = await import('./self-heal.js');
    const { gzipSync } = await import('zlib');
    const store = await createStore();
    const gz = gzipSync(Buffer.from(JSON.stringify({ type: 'user', message: { role: 'user', content: 'big' } }) + '\n'));
    await store.putRawSession('listed-too-large', 'claude', 1760000800000, gz, RAW_PARSE_MAX_BYTES + 1);

    const fetched: string[] = [];
    const spy = Object.create(store) as typeof store;
    spy.getRawSession = async (sid: string) => { fetched.push(sid); return store.getRawSession(sid); };
    const r = await selfHealTenant(spy, { sinceMs: 1760000800000, dryRun: true, limit: 10 });
    expect(r.scanned).toBe(1);
    expect(r.tooLarge).toBe(1);
    expect(fetched).not.toContain('listed-too-large');
    await store.close();
  });

  // Appends do not update the archive, so a view can hold messages the archive
  // lacks. Rebuilding it from that archive would drop them.
  test('an archive with fewer messages than the view leaves the prompt row and the view alone', async () => {
    const { createStore, createMetadataCache, buildRawContainer, gzipContainer, parseTranscriptFromContainer, TRANSCRIPT_VERSION } = await import('../imports.js');
    const { healSessionFromArchive } = await import('./self-heal.js');
    const store = await createStore();
    const metaCache = await createMetadataCache();
    const id = 'heal-prompts-behind';
    const mtime = 1760000500000;
    const container = buildRawContainer({ tool: 'claude', mtime, files: [{ name: `${id}.jsonl`, bytes: Buffer.from(jsonl(6), 'utf-8') }] });
    const archived = parseTranscriptFromContainer(container).messages;
    const { gz, size } = gzipContainer(container);
    await store.putRawSession(id, 'claude', mtime, gz, size);
    await store.setItem({
      id, sourceType: 'session', title: 'message 0 zorptext', projectPath: '/home/user/code/example',
      contentPreview: 'message 0', filePath: '', mtime, extra: { tool: 'claude', synced: true },
    } as Parameters<typeof store.setItem>[0]);
    const view = [...archived, { line: 99, role: 'user', content: 'an appended prompt the archive lacks' }];
    await store.setCachedContent(id, 'session', mtime, JSON.stringify({ v: TRANSCRIPT_VERSION, messages: view, subagents: [], o: 0 }));
    await store.addChunksFTS([{ chunkId: `${id}:sync:0`, itemId: id, sourceType: 'session', chunkType: 'user', text: 'message 0 zorptext', title: 't', projectPath: '/home/user/code/example', filePath: '', mtime } as Parameters<typeof store.addChunksFTS>[0][0]]);
    const oldRow = { sessionId: id, prompts: [{ line: 1, ts: 0, text: 'message 0 zorptext' }], summary: {} };
    await metaCache.setCompute(id, 'markers', mtime, oldRow);

    const r = await healSessionFromArchive(store, id, { metaCache });
    expect(r).toMatchObject({ healed: false, reason: 'healthy' });
    expect(JSON.parse((await store.getCachedContentStale(id, 'session'))!.content).messages).toHaveLength(view.length);
    expect((await metaCache.getComputeStale<unknown>(id, 'markers'))!.data).toEqual(oldRow);

    await metaCache.close();
    await store.close();
  });

  // The HTTP route has a gateway deadline; the background sweep does not. An
  // unbounded pass costs ~150ms per session, so the route's own default —
  // "scan everything" — took 125s on a real tenant and returned 524 every
  // time. `limit` is what makes the route answerable, and `truncated` is what
  // stops a capped answer reading as "your whole history is healthy".
  test('limit caps the pass, reports what it skipped, and takes the freshest first', async () => {
    const { createStore } = await import('../imports.js');
    const { selfHealTenant } = await import('./self-heal.js');
    const { gzipSync } = await import('zlib');
    const store = await createStore();

    const base = 1760000300000;
    for (let i = 0; i < 5; i++) {
      const body = JSON.stringify({ type: 'user', message: { role: 'user', content: `body ${i}` } });
      const gz = gzipSync(Buffer.from(body + '\n'));
      await store.putRawSession(`cap-${i}`, 'claude', base + i * 1000, gz, gz.length, 'git:github.com/o/repo', '/home/u/repo');
    }

    const capped = await selfHealTenant(store, { sinceMs: 0, dryRun: true, limit: 2 });
    expect(capped.scanned).toBe(2);
    expect(capped.eligible).toBeGreaterThanOrEqual(5);
    expect(capped.truncated).toBe(true);

    // No limit: everything, and it must not claim truncation.
    const full = await selfHealTenant(store, { sinceMs: 0, dryRun: true });
    expect(full.scanned).toBe(full.eligible);
    expect(full.truncated).toBe(false);
    expect(full.scanned).toBeGreaterThan(capped.scanned);
    await store.close();
  });

  test('signal stops selfHealTenant mid-pass without scanning remaining rows', async () => {
    const { selfHealTenant } = await import('./self-heal.js');
    const controller = new AbortController();
    const seen: string[] = [];
    const fakeStore = {
      tombstonedWithRemains: async () => [],
      listRawSessionVersions: async () => [
        { session_id: 's-1', mtime: 3000, size: 10 },
        { session_id: 's-2', mtime: 2000, size: 10 },
        { session_id: 's-3', mtime: 1000, size: 10 },
      ],
      tombstonedAmong: async (ids: string[]) => {
        seen.push(ids[0]);
        controller.abort();
        return new Set(ids);
      },
    } as unknown as Parameters<typeof selfHealTenant>[0];

    const r = await selfHealTenant(fakeStore, { dryRun: true, signal: controller.signal });
    expect(r.scanned).toBe(1);
    expect(r.stopped).toBe(true);
    expect(seen).toEqual(['s-1']);
  });

  test('stops on the first ended-pool error without logging it per session', async () => {
    const { selfHealTenant } = await import('./self-heal.js');
    const calls: string[] = [];
    const stderrWrites: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    const fakeStore = {
      tombstonedWithRemains: async () => [],
      listRawSessionVersions: async () => [
        { session_id: 'p-1', mtime: 3000, size: 10 },
        { session_id: 'p-2', mtime: 2000, size: 10 },
        { session_id: 'p-3', mtime: 1000, size: 10 },
      ],
      tombstonedAmong: async (ids: string[]) => {
        calls.push(ids[0]);
        throw new Error('Cannot use a pool after calling end on the pool');
      },
    } as unknown as Parameters<typeof selfHealTenant>[0];

    process.stderr.write = ((chunk: unknown, ...args: unknown[]) => {
      stderrWrites.push(String(chunk));
      return (origWrite as (...a: unknown[]) => boolean)(chunk, ...args);
    }) as typeof process.stderr.write;

    try {
      const r = await selfHealTenant(fakeStore, { dryRun: true });
      expect(r.scanned).toBe(1);
      expect(r.stopped).toBe(true);
      expect(calls).toEqual(['p-1']);
      const errorLines = stderrWrites.filter((line) => line.includes('Cannot use a pool after calling end on the pool'));
      expect(errorLines).toHaveLength(0);
    } finally {
      process.stderr.write = origWrite;
    }
  });
});
