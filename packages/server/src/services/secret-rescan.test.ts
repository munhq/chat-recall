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

import { rescanAllTenants, rescanTenant } from './secret-rescan.js';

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
      getCachedContentStale: async (id: string) => {
        seen.push(id);
        controller.abort();
        return { content: JSON.stringify({ messages: [{ content: 'hello' }] }) };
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
      getCachedContentStale: async (id: string) => {
        seen.push(id);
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
