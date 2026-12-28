/**
 * A repair holds: the second pass over the same archives writes nothing.
 *
 * In 24 hours, 61 passes counted 11,988 repairs of 238 chats, and 197 of these
 * chats came back in half of the passes or more. Each chat below is one that a
 * pass repairs, or one that a pass counted as damaged each time.
 */
import { gunzipContainer } from '@chat-recall/engine/test-support/archive.js';
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let dataDir: string;
let prevDataDir: string | undefined;

beforeAll(() => {
  prevDataDir = process.env.CHAT_RECALL_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), 'cr-selfheal-twice-'));
  process.env.CHAT_RECALL_DATA_DIR = dataDir;
});
afterAll(() => {
  if (prevDataDir === undefined) delete process.env.CHAT_RECALL_DATA_DIR;
  else process.env.CHAT_RECALL_DATA_DIR = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const user = (uuid: string, content: string) => JSON.stringify({ type: 'user', uuid, message: { role: 'user', content } });
const assistant = (uuid: string, content: unknown[]) => JSON.stringify({ type: 'assistant', uuid, message: { role: 'assistant', content } });
const edit = assistant('e1', [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: '/home/user/code/example/a.ts', content: 'export const a = 1;\n' } }]);

const MTIME = 1760000000000;
const CHATS: Record<string, string[]> = {
  truncated: [user('u1', 'rename the gateway'), assistant('a1', [{ type: 'text', text: 'renamed' }]), edit],
  // The repair puts a backslash back, so the archive gets longer.
  'longer-repair': [
    user('u1', 'deploy the gateway'),
    String.raw`{"type":"user","uuid":"u2","message":{"role":"user","content":"why does curl -H \"Authorization: Bearer [REDACTED:auth-header]" fail"}}`,
  ],
  // The repair takes a stray backslash away, so the archive gets shorter.
  'shorter-repair': [
    user('u1', 'print the settings'),
    String.raw`{"type":"user","uuid":"u2","message":{"role":"user","content":"the value is \[REDACTED:env-secret] here"}}`,
  ],
  // Messages with no text: search has nothing to index.
  'tool-calls-only': [assistant('a1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }])],
  // No message at all: the prune after a sync deletes a row with no content.
  'no-message': [JSON.stringify({ type: 'file-history-snapshot', messageId: 'm1' })],
};

/** Counts the commits that other connections make to each database file. */
function watchWrites(dir: string) {
  const files = readdirSync(dir).filter((f) => f.endsWith('.db'));
  const dbs = files.map((f) => new Database(join(dir, f), { readonly: true }));
  return {
    files,
    versions: () => dbs.map((db) => db.pragma('data_version', { simple: true }) as number),
    close: () => { for (const db of dbs) db.close(); },
  };
}

describe('two repair passes', () => {
  test('the second pass over a repaired chat writes nothing', async () => {
    const { createStore, createMetadataCache, buildRawContainer, gzipContainer, TRANSCRIPT_VERSION } = await import('../imports.js');
    const { selfHealTenant } = await import('./self-heal.js');
    const store = await createStore();
    await (await createMetadataCache()).close();
    const sizes = new Map<string, number>();
    for (const [id, lines] of Object.entries(CHATS)) {
      const container = buildRawContainer({ tool: 'claude', mtime: MTIME, files: [{ name: `${id}.jsonl`, bytes: Buffer.from(lines.join('\n') + '\n') }] });
      const { gz, size } = gzipContainer(container);
      sizes.set(id, size);
      await store.putRawSession(id, 'claude', MTIME, gz, size, 'git:github.com/owner/repo', '/home/user/code/example');
      if (id === 'no-message') continue;
      await store.setItem({
        id, sourceType: 'session', title: id, projectPath: '/home/user/code/example', projectId: 'git:github.com/owner/repo',
        contentPreview: id, filePath: '', mtime: MTIME, extra: { tool: 'claude', synced: true },
      } as Parameters<typeof store.setItem>[0]);
      await store.setCachedContent(id, 'session', MTIME, JSON.stringify({ v: TRANSCRIPT_VERSION, messages: [], subagents: [], o: 0 }));
    }

    const first = await selfHealTenant(store);
    expect(first.scanned).toBe(Object.keys(CHATS).length);
    expect(first.damagedIds.map((d) => d.split(':')[0]).sort()).toEqual(['longer-repair', 'shorter-repair', 'tool-calls-only', 'truncated']);
    expect(first.healed).toBe(4);
    for (const id of ['longer-repair', 'shorter-repair']) {
      const raw = (await store.getRawSession(id))!;
      for (const line of gunzipContainer(raw.gz)!.files[0].text.split('\n').filter(Boolean)) expect(() => JSON.parse(line)).not.toThrow();
      expect(JSON.parse((await store.getCachedContentStale(id, 'session'))!.content).messages).toHaveLength(2);
    }
    expect((await store.getRawSession('longer-repair'))!.size).toBeGreaterThan(sizes.get('longer-repair')!);
    expect((await store.getRawSession('shorter-repair'))!.size).toBeLessThan(sizes.get('shorter-repair')!);

    // A sync prunes the empty sessions between two passes.
    expect(await store.pruneEmptySessions()).toBe(0);

    const writes = watchWrites(dataDir);
    expect(writes.files.length).toBeGreaterThan(0);
    try {
      const before = writes.versions();
      const second = await selfHealTenant(store);
      expect(second).toMatchObject({ scanned: first.scanned, damaged: 0, healed: 0, recheckEnqueued: 0, deletedPurged: 0, damagedIds: [] });
      expect(writes.versions()).toEqual(before);

      // The counter sees a write of the store.
      await store.kvSet('test', 'watch', 'x');
      expect(writes.versions()).not.toEqual(before);
    } finally { writes.close(); }
    await store.close();
  });

  test('a capture that arrived during the repair stays', async () => {
    const { createStore } = await import('../imports.js');
    const store = await createStore();
    const old = Buffer.from('old'), newer = Buffer.from('newer'), repaired = Buffer.from('repaired');
    await store.putRawSession('raced', 'claude', MTIME, old, 300);
    await store.putRawSession('raced', 'claude', MTIME + 1, newer, 400);
    expect(await store.replaceRawSession('raced', { size: 300, mtime: MTIME }, repaired, 299)).toBe(false);
    expect((await store.getRawSession('raced'))!.gz.equals(newer)).toBe(true);
    expect(await store.replaceRawSession('raced', { size: 400, mtime: MTIME + 1 }, repaired, 399)).toBe(true);
    expect(await store.getRawSession('raced')).toMatchObject({ size: 399, mtime: MTIME + 1 });
    await store.close();
  });
});
