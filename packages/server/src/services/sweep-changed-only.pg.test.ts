/**
 * A pass opens only the sessions that changed, and one worker holds it.
 *
 * In 24 hours, the repair passes read 260,123 archives to repair 238 chats, and
 * each worker started its own pass. These tests count the reads of the archives.
 *
 * The suite runs on SQLite, and also on Postgres when DATABASE_URL is set. The
 * archives are then objects, and the lock of the pass is a lock of Postgres.
 */
import { describe, test, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PG_URL = process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;
const tenants: string[] = [];
vi.mock('../imports.js', async (original) => ({
  ...await original<typeof import('../imports.js')>(),
  createControlPlane: async () => ({ listTenants: async () => tenants, close: async () => {} }),
}));

import { createStore, createMetadataCache, runWithTenant, buildRawContainer, gzipContainer, parseTranscriptFromContainer, TRANSCRIPT_VERSION, type SourceType } from '../imports.js';
import { SqliteStore } from '@chat-recall/engine/core/store/sqlite.js';
import { PgStore } from '@chat-recall/engine/core/store/pg.js';
import { resetObjectStore, setObjectStoreForTests } from '@chat-recall/engine/core/store/object-store.js';
import { installServerRulePack, _clearServerRulePack } from '@chat-recall/engine/core/secret-redactor.js';
import { PgLockLeases } from '../data/pg-lock-leases.js';
import type { Leases } from '../data/shared-counters.js';
import { job } from '../data/rules.js';
import { selfHealSweepAllTenants } from './self-heal.js';
import { rescanAllTenants } from './secret-rescan.js';

const MTIME = 1760000000000;
const IDS = ['chat-a', 'chat-b', 'chat-c'];
type Store = Awaited<ReturnType<typeof createStore>>;

const jsonl = (id: string, n: number) => Array.from({ length: n }, (_, i) => JSON.stringify({
  type: i % 2 ? 'assistant' : 'user', uuid: `u${i}`, message: { role: i % 2 ? 'assistant' : 'user', content: i % 2 ? [{ type: 'text', text: `${id} message ${i}` }] : `${id} message ${i}` },
})).join('\n') + '\n';

/** Leases for workers of one process, where no Postgres is. */
function sharedLeases(): () => Leases {
  const owner = new Map<string, object>();
  return () => {
    const me = {};
    return {
      held: async () => [...owner].filter(([, o]) => o === me).map(([id]) => id),
      claim: async (_scope, ids) => ids.filter((id) => !owner.has(id) && owner.set(id, me)),
      release: async (_scope, ids) => { for (const id of ids) if (owner.get(id) === me) owner.delete(id); },
    };
  };
}

for (const backend of ['sqlite', ...(PG_URL ? ['postgres'] : [])]) {
describe(`a pass over changed sessions [${backend}]`, () => {
  const isPg = backend === 'postgres';
  const saved = { dir: process.env.CHAT_RECALL_DATA_DIR, storage: process.env.CHAT_RECALL_STORAGE };
  let dir: string;
  let tenant: string;
  /** The archives that were opened, in order. */
  let opened: string[] = [];
  /** A read of an archive waits for this. */
  let gate: Promise<void> = Promise.resolve();
  const workers: PgLockLeases[] = [];
  let worker: () => Leases;

  beforeAll(() => { process.env.CHAT_RECALL_STORAGE = backend; });
  afterAll(() => {
    for (const [name, value] of [['CHAT_RECALL_DATA_DIR', saved.dir], ['CHAT_RECALL_STORAGE', saved.storage]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cr-changed-only-'));
    process.env.CHAT_RECALL_DATA_DIR = dir;
    tenant = `changed_${randomUUID().slice(0, 8)}`;
    tenants.splice(0, tenants.length, tenant);
    opened = [];
    gate = Promise.resolve();
    if (isPg) {
      // The archives are objects here, so a read of an archive is a read of its object.
      const objects = new Map<string, Buffer>();
      setObjectStoreForTests({
        put: async (key: string, body: Buffer) => { objects.set(key, body); },
        get: async (key: string) => {
          const id = /^raw\/[^/]+\/(.+)\.[0-9a-f]{16}\.gz$/.exec(key)?.[1];
          if (id) { opened.push(id); await gate; }
          return objects.get(key)!;
        },
        delete: async (key: string) => { objects.delete(key); },
      } as unknown as Parameters<typeof setObjectStoreForTests>[0]);
      const name = randomUUID();
      worker = () => { const l = new PgLockLeases(PG_URL!, name); workers.push(l); return l; };
    } else {
      const read = SqliteStore.prototype.getRawSession;
      vi.spyOn(SqliteStore.prototype, 'getRawSession').mockImplementation(async function (this: SqliteStore, id: string) {
        opened.push(id);
        await gate;
        return read.call(this, id);
      });
      worker = sharedLeases();
    }
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    _clearServerRulePack();
    if (isPg) resetObjectStore();
    await Promise.all(workers.splice(0).map((w) => w.close()));
    rmSync(dir, { recursive: true, force: true });
  });

  const inStore = <T>(fn: (store: Store) => Promise<T>): Promise<T> => runWithTenant(tenant, async () => {
    const store = await createStore();
    try { return await fn(store); } finally { await store.close(); }
  });

  /** What a full sync writes: the archive, the metadata row and the view of its messages. */
  async function sync(store: Store, id: string, messages: number, viewed = messages): Promise<void> {
    const container = buildRawContainer({ tool: 'claude', mtime: MTIME + messages, files: [{ name: `${id}.jsonl`, bytes: Buffer.from(jsonl(id, messages)) }] });
    const { gz, size } = gzipContainer(container);
    await store.putRawSession(id, 'claude', MTIME + messages, gz, size, 'git:github.com/owner/repo', '/home/user/code/example');
    await store.setItem({
      id, sourceType: 'session' as SourceType, title: id, projectPath: '/home/user/code/example', projectId: 'git:github.com/owner/repo',
      contentPreview: id, filePath: '', mtime: MTIME + messages, extra: { tool: 'claude' },
    } as Parameters<Store['setItem']>[0]);
    await writeView(store, id, parseTranscriptFromContainer(container).messages.slice(0, viewed), MTIME + messages);
  }
  const writeView = (store: Store, id: string, messages: unknown[], mtime: number) =>
    store.setCachedContent(id, 'session', mtime, JSON.stringify({ v: TRANSCRIPT_VERSION, messages, subagents: [], o: 0 }), messages.length);
  const viewLength = (id: string) => inStore(async (store) => JSON.parse((await store.getCachedContentStale(id, 'session'))!.content).messages.length);
  const pass = async () => { opened = []; const r = await selfHealSweepAllTenants({ leases: worker() }); return { r, opened: [...opened].sort() }; };

  test('the repair pass opens an archive again only when its numbers differ', () => job('test', async () => {
    await inStore(async (store) => { for (const id of IDS) await sync(store, id, 4); });
    expect((await pass()).opened).toEqual(IDS);
    expect(await pass()).toMatchObject({ opened: [], r: { scanned: 0, healed: 0 } });

    // A new capture of one chat.
    await inStore((store) => sync(store, 'chat-b', 6));
    expect((await pass()).opened).toEqual(['chat-b']);
    expect((await pass()).opened).toEqual([]);

    // A view that lost messages. Its archive did not change.
    await inStore((store) => writeView(store, 'chat-c', [{ line: 1, role: 'user', content: 'stub' }], MTIME + 9));
    expect(await pass()).toMatchObject({ opened: ['chat-c'], r: { healed: 1 } });
    expect(await viewLength('chat-c')).toBe(4);
    expect((await pass()).opened).toEqual([]);

    // A view that lost its search chunks.
    await inStore((store) => store.deleteItemFTS('session', 'chat-a'));
    expect(await pass()).toMatchObject({ opened: ['chat-a'], r: { healed: 1 } });
    expect((await pass()).opened).toEqual([]);

    // An older client that replaced the diff after the check.
    await new Promise((r) => setTimeout(r, 5));
    await runWithTenant(tenant, async () => {
      const cache = await createMetadataCache();
      try { await cache.setCompute('chat-a', 'diff', MTIME, { files: [] }); } finally { await cache.close(); }
    });
    expect((await pass()).opened).toEqual(['chat-a']);
    expect((await pass()).opened).toEqual([]);
  }));

  test('an append adds messages to a view and opens no archive', () => job('test', async () => {
    await inStore((store) => sync(store, 'chat-a', 4));
    expect((await pass()).opened).toEqual(['chat-a']);
    await inStore((store) => writeView(store, 'chat-a', Array.from({ length: 7 }, (_, i) => ({ line: i + 1, role: 'user', content: `m${i}` })), MTIME + 20));
    expect((await pass()).opened).toEqual([]);
  }));

  test('a second worker does not start the same pass, and the two read each archive one time', () => job('test', async () => {
    await inStore(async (store) => { for (const id of IDS) await sync(store, id, 4, 2); });
    let open!: () => void;
    gate = new Promise((r) => { open = r; });
    const [a, b] = [worker(), worker()];
    const first = selfHealSweepAllTenants({ leases: a });
    try {
      // The first worker is inside its pass: it waits for its first archive.
      await expect.poll(() => opened.length).toBe(1);
      expect(await selfHealSweepAllTenants({ leases: b })).toMatchObject({ heldElsewhere: true, scanned: 0 });
      expect(opened).toHaveLength(1);
    } finally { open(); }
    expect(await first).toMatchObject({ scanned: 3, healed: 3 });
    expect([...opened].sort()).toEqual(IDS);

    // The lock is free after the pass, and nothing is left to open.
    expect(await selfHealSweepAllTenants({ leases: b })).toEqual({ scanned: 0, healed: 0, damaged: 0, recheckEnqueued: 0, tenants: 1 });
    expect(opened).toHaveLength(3);
  }));

  test('the secret scan reads a session again only when its text or the rules changed', () => job('test', async () => {
    await inStore(async (store) => { for (const id of IDS) await sync(store, id, 4); });
    const read: string[] = [];
    const proto = (isPg ? PgStore : SqliteStore).prototype as SqliteStore;
    const texts = proto.getCachedContentStaleMany;
    vi.spyOn(proto, 'getCachedContentStaleMany').mockImplementation(async function (this: SqliteStore, type: string, ids: string[]) {
      read.push(...ids);
      return texts.call(this, type, ids);
    });
    const scan = async () => { read.length = 0; const r = await rescanAllTenants({ leases: worker() }); return { scanned: r.scanned, read: [...read].sort() }; };

    expect(await scan()).toEqual({ scanned: 3, read: IDS });
    expect(await scan()).toEqual({ scanned: 0, read: [] });
    await inStore((store) => sync(store, 'chat-b', 6));
    expect(await scan()).toEqual({ scanned: 1, read: ['chat-b'] });
    installServerRulePack({ version: 'v1', rules: [{ name: 'example-key', regex: 'exk_[a-z0-9]{20}' }] });
    expect(await scan()).toEqual({ scanned: 3, read: IDS });
    expect(await scan()).toEqual({ scanned: 0, read: [] });

    // A worker that holds the scan keeps the second one out.
    const [a, b] = [worker(), worker()];
    await a.claim('pass', ['secret-rescan'], 60_000);
    expect(await rescanAllTenants({ leases: b })).toMatchObject({ heldElsewhere: true, scanned: 0 });
    await a.release('pass', ['secret-rescan']);
  }));
});
}
