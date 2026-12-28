/**
 * The archive of a session goes to object storage, and the sync request names its key.
 *
 * An archive in the request passed through the memory of the server: +280 MiB for one
 * archive of 32 MB (issue #16). These tests run a real walk of the collector.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipContainer } from '@chat-recall/engine/test-support/archive.js';
import { startConformantServer, type ConformantServer, type ConformantServerOptions } from './conformant-server.js';
import { _resetArchiveTargets, sendArchivesFirst } from './raw-archive-first.js';
import { _resetBreakers } from './target-breaker.js';

const SECRET = 'AKIAIOSFODNN7EXAMPLE';
const IDS = ['11111111-2222-4333-8444-000000000001', '11111111-2222-4333-8444-000000000002'];
const HOMES = ['CLAUDE_HOME', 'GEMINI_HOME', 'CODEX_HOME', 'AGY_HOME', 'CURSOR_HOME', 'CURSOR_IDE_HOME', 'HERMES_HOME', 'PI_HOME'];

let sandbox: string;
let server: ConformantServer;
let saved: NodeJS.ProcessEnv;

beforeEach(() => {
  saved = { ...process.env };
  sandbox = mkdtempSync(join(tmpdir(), 'cr-archive-first-'));
  for (const name of HOMES) process.env[`CHAT_RECALL_${name}`] = join(sandbox, name);
  Object.assign(process.env, {
    HOME: sandbox, USERPROFILE: sandbox, CHAT_RECALL_DATA_DIR: join(sandbox, 'data'),
    CHAT_RECALL_OPENCODE_DB: join(sandbox, 'none.db'), CHAT_RECALL_TELEMETRY: '0',
    // The cgroup of a runner can hold more than the default bound, and the walk then stops after one session.
    CHAT_RECALL_WATCH_RSS_MAX_MB: '1000000', CHAT_RECALL_WATCH_GROWTH_MAX_MB: '1000000',
  });
  const dir = join(sandbox, 'CLAUDE_HOME', 'projects', '-home-user-code-example');
  mkdirSync(dir, { recursive: true });
  for (const id of IDS) {
    const line = (role: string, content: string, uuid: string, parentUuid: string | null) => JSON.stringify({
      parentUuid, isSidechain: false, type: role, message: { role, content }, uuid, sessionId: id,
      timestamp: '2026-06-16T12:00:00.000Z', cwd: '/home/user/code/example', version: '2.0.0',
    });
    writeFileSync(join(dir, `${id}.jsonl`), `${line('user', `the old key was ${SECRET}`, 'u1', null)}\n${line('assistant', `Rotated the key of ${id}.`, 'a1', 'u1')}\n`);
  }
  _resetBreakers();
  _resetArchiveTargets();
});
afterEach(async () => {
  await server?.close();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  rmSync(sandbox, { recursive: true, force: true });
});

async function walk(options: ConformantServerOptions): Promise<void> {
  server = await startConformantServer(options);
  mkdirSync(join(sandbox, 'data'), { recursive: true });
  writeFileSync(join(sandbox, 'data', 'credentials.json'), JSON.stringify({ targets: [{ serverUrl: server.url, token: 'ct_example' }] }));
  const { syncSessions } = await import('./sync-client.js');
  await syncSessions({ cleartextPaths: true });
}
const sessions = () => server.uploaded().filter((c) => IDS.includes(c.session_id as string)).sort((a, b) => String(a.session_id).localeCompare(String(b.session_id)));

describe('the archives of a walk', () => {
  test('go to object storage first, and no request holds raw_b64', async () => {
    await walk({ objectStorage: 'accept' });
    const sent = sessions();
    expect(sent.map((c) => c.session_id)).toEqual(IDS);
    for (const conv of sent) {
      const container = gunzipContainer(server.objects.get(conv.raw_key as string)!);
      const text = container.files[0].text;
      expect(text).toContain(`Rotated the key of ${conv.session_id}.`);
      expect(text).not.toContain(SECRET);
      expect(conv.raw_size).toBe(Buffer.byteLength(JSON.stringify(container)));
    }
    expect(server.requests.filter((r) => JSON.stringify(r.body ?? '').includes('raw_b64'))).toEqual([]);
    // One request gives the keys of the batch, and the bytes are in the bucket before the sync request.
    expect(server.requests.filter((r) => r.path === '/api/sync/raw-upload/keys')).toHaveLength(1);
    const order = server.requests.map((r) => r.path);
    const request = server.requests.findIndex((r) => r.path === '/api/sync' && JSON.stringify(r.body).includes('raw_key'));
    expect(order.findLastIndex((p) => p.startsWith('/bucket/'))).toBeLessThan(request);
  });

  test('stay in the request for a server with no object storage, which is asked one time', async () => {
    await walk({});
    for (const conv of sessions()) {
      expect(conv.raw_b64).toBeTruthy();
      expect(conv.raw_key).toBeUndefined();
    }
    const again = { session_id: IDS[0], raw_b64: 'YQ==' };
    await sendArchivesFirst(server.url, undefined, [again]);
    expect(again.raw_b64).toBe('YQ==');
    expect(server.requests.filter((r) => r.path === '/api/sync/raw-upload/keys')).toHaveLength(1);
  });

  test('stay in the request when this machine cannot write to the bucket', async () => {
    await walk({ objectStorage: 'refuse' });
    expect(sessions()).toHaveLength(IDS.length);
    for (const conv of sessions()) expect(conv.raw_b64).toBeTruthy();
  });
});
