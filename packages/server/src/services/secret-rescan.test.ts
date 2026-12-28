import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createControlPlane: vi.fn(),
  createStore: vi.fn(),
  runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<unknown>) => fn()),
  notifyVerifiedSecrets: vi.fn(async () => 0),
  logInfo: vi.fn(),
  logError: vi.fn(),
  logWarn: vi.fn(),
}));

vi.mock('../imports.js', () => ({
  createControlPlane: mocks.createControlPlane,
  createStore: mocks.createStore,
  runWithTenant: mocks.runWithTenant,
  RAW_PARSE_MAX_BYTES: 21 * 1024 * 1024,
}));

vi.mock('./notify.js', () => ({
  notifyVerifiedSecrets: mocks.notifyVerifiedSecrets,
}));

vi.mock('@chat-recall/engine/core/logger.js', () => ({
  createLogger: () => ({
    info: mocks.logInfo,
    error: mocks.logError,
    warn: mocks.logWarn,
    debug: vi.fn(),
  }),
}));

import v8 from 'node:v8';
import vm from 'node:vm';
import { rescanAllTenants, rescanSession, rescanTenant } from './secret-rescan.js';
import { BATCH_BYTES } from '../util/size-batches.js';

/** A text in pieces of 7 characters. */
async function* pieces(text: string): AsyncGenerator<string> {
  for (let i = 0; i < text.length; i += 7) yield text.slice(i, i + 7);
}

describe('secret-rescan cancellation and ended-pool handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('rescanTenant exits immediately when signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const listRawSessionVersions = vi.fn();
    const fakeStore = { listRawSessionVersions } as unknown as Parameters<typeof rescanTenant>[0];

    const res = await rescanTenant(fakeStore, 't1', { signal: controller.signal });

    expect(res).toEqual({ scanned: 0, sessionsWithMisses: 0, written: 0, alerted: 0, stopped: true });
    expect(listRawSessionVersions).not.toHaveBeenCalled();
    expect(mocks.logError).not.toHaveBeenCalled();
  });

  test('rescanTenant stops mid-pass when signal aborts without scanning remaining rows', async () => {
    const controller = new AbortController();
    const seen: string[] = [];
    const fakeStore = {
      listRawSessionVersions: async () => [
        { session_id: 's-1', mtime: 3000, size: 10 },
        { session_id: 's-2', mtime: 2000, size: 10 },
        { session_id: 's-3', mtime: 1000, size: 10 },
      ],
      sessionContentBytesMany: async () => new Map(),
      getCachedContentStaleMany: async (_type: string, ids: string[]) => {
        seen.push(ids[0]);
        controller.abort();
        return new Map(ids.map((id) => [id, { content: JSON.stringify({ messages: [{ content: 'hello' }] }), mtime: 1 }]));
      },
    } as unknown as Parameters<typeof rescanTenant>[0];

    const res = await rescanTenant(fakeStore, 't1', { signal: controller.signal });

    expect(res.scanned).toBe(1);
    expect(res.stopped).toBe(true);
    expect(seen).toEqual(['s-1']);
    expect(mocks.notifyVerifiedSecrets).not.toHaveBeenCalled();
    expect(mocks.logError).not.toHaveBeenCalled();
  });

  test('rescanTenant stops immediately on ended-pool error and logs once at info', async () => {
    const seen: string[] = [];
    const fakeStore = {
      listRawSessionVersions: async () => [
        { session_id: 'p-1', mtime: 3000, size: 10 },
        { session_id: 'p-2', mtime: 2000, size: 10 },
        { session_id: 'p-3', mtime: 1000, size: 10 },
      ],
      sessionContentBytesMany: async () => new Map(),
      getCachedContentStaleMany: async (_type: string, ids: string[]) => {
        seen.push(ids[0]);
        throw new Error('Cannot use a pool after calling end on the pool');
      },
    } as unknown as Parameters<typeof rescanTenant>[0];

    const res = await rescanTenant(fakeStore, 't1');

    expect(res.scanned).toBe(1);
    expect(res.stopped).toBe(true);
    expect(seen).toEqual(['p-1']);
    expect(mocks.logError).not.toHaveBeenCalled();
    expect(mocks.logInfo).toHaveBeenCalledTimes(1);
  });

  test('the pass holds one batch of texts at a time', async () => {
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const live = (): number => { gc(); return v8.getHeapStatistics().used_heap_size; };
    const MB = 1024 * 1024, SIZE = 2 * MB;
    const start = live();
    const grown: number[] = [];
    const batches: string[][] = [];
    const fakeStore = {
      listRawSessionVersions: async () => Array.from({ length: 24 }, (_, i) => ({ session_id: `s-${i}`, mtime: 100 - i, size: SIZE })),
      sessionContentBytesMany: async () => new Map(),
      getCachedContentStaleMany: async (_type: string, ids: string[]) => {
        grown.push(live() - start);
        batches.push(ids);
        return new Map(ids.map((id) => [id, { content: JSON.stringify({ messages: [{ content: `${id} ${'word '.repeat(SIZE / 5 - 40)}` }] }), mtime: 1 }]));
      },
    } as unknown as Parameters<typeof rescanTenant>[0];

    const res = await rescanTenant(fakeStore, 't1', { limit: 2000 });

    expect(res.scanned).toBe(24);
    expect(batches.flat()).toHaveLength(24);
    expect(batches.map((b) => b.length * SIZE <= BATCH_BYTES)).toEqual([true, true, true]);
    // Before each read the heap is free of the batch before it.
    expect(Math.max(...grown)).toBeLessThan(8 * MB);
  });

  test('a session larger than a batch is read one message at a time, whatever the size of its base', async () => {
    const whole = vi.fn(async (_type: string, ids: string[]) => new Map(ids.map((id) => [id, { content: '{"messages":[]}', mtime: 1 }])));
    const read: string[] = [];
    const fakeStore = {
      listRawSessionVersions: async () => [
        { session_id: 'paged', mtime: 3000, size: 140 * 1024 * 1024 },
        { session_id: 'large-base', mtime: 2000, size: 140 * 1024 * 1024 },
        { session_id: 'small', mtime: 1000, size: 10 },
      ],
      sessionContentBytesMany: async () => new Map([['paged', 40], ['large-base', 60 * 1024 * 1024], ['small', 10]]),
      getCachedContentStaleMany: whole,
      async *sessionBodyPieces(id: string) {
        read.push(id);
        yield pieces('{"messages":[]}');
        yield pieces(JSON.stringify({ v: 6, messages: [{ line: 1, content: 'a "quoted" line' }, { content: 'the key is AKIAIOSFODNN7EXAMPLE' }], o: 1 }));
      },
      secretFindingsForSession: async () => [],
      addSecretFindings: async (_id: string, f: unknown[]) => ({ written: f.length }),
    } as unknown as Parameters<typeof rescanTenant>[0];

    const res = await rescanTenant(fakeStore, 't1', { limit: 2000 });

    expect(res).toMatchObject({ scanned: 3, sessionsWithMisses: 2 });
    expect(read).toEqual(['paged', 'large-base']);
    expect(whole.mock.calls.map((c) => c[1])).toEqual([['small']]);
  });

  test('a secret in the first window of a long session is found one time, with its line', async () => {
    const filler = `${'word '.repeat(2000)}\n`.repeat(100);          // 1 MB, 100 lines
    const contents = ['intro', 'the key is AKIAIOSFODNN7EXAMPLE', ...Array.from({ length: 9 }, () => filler)];
    const found: Array<{ line: number }> = [];
    const store = {
      async *sessionBodyPieces() { yield blocks(JSON.stringify({ messages: contents.map((content) => ({ content })) })); },
      secretFindingsForSession: async () => [],
      addSecretFindings: async (_id: string, f: Array<{ line: number }>) => { found.push(...f); return { written: f.length }; },
    } as unknown as Parameters<typeof rescanSession>[0];
    async function* blocks(text: string) { for (let i = 0; i < text.length; i += 65_536) yield text.slice(i, i + 65_536); }
    expect(await rescanSession(store, 'long')).toMatchObject({ missed: 1, written: 1 });
    expect(found.map((f) => f.line)).toEqual([2]);
  });

  test('rescanAllTenants stops immediately on pre-aborted signal and ended-pool listTenants', async () => {
    const controller = new AbortController();
    controller.abort();

    const abortedRes = await rescanAllTenants({ signal: controller.signal });
    expect(abortedRes).toEqual({ scanned: 0, sessionsWithMisses: 0, written: 0, alerted: 0, tenants: 0 });
    expect(mocks.createControlPlane).not.toHaveBeenCalled();

    const close = vi.fn(async () => {});
    mocks.createControlPlane.mockResolvedValue({
      listTenants: async () => {
        throw new Error('Cannot use a pool after calling end on the pool');
      },
      close,
    });

    const poolEndedRes = await rescanAllTenants();
    expect(poolEndedRes).toEqual({ scanned: 0, sessionsWithMisses: 0, written: 0, alerted: 0, tenants: 0 });
    expect(close).toHaveBeenCalledTimes(1);
    expect(mocks.createStore).not.toHaveBeenCalled();
    expect(mocks.logError).not.toHaveBeenCalled();
    expect(mocks.logInfo).toHaveBeenCalledTimes(1);
  });
});
