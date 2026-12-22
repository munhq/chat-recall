import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createControlPlane: vi.fn(),
  createVectorStore: vi.fn(),
  getEmbedder: vi.fn(() => ({ name: 'fake-embedder' })),
  tenantLimits: vi.fn(async () => ({ embeddings: true })),
  logInfo: vi.fn(),
  logError: vi.fn(),
  logDebug: vi.fn(),
}));

vi.mock('../imports.js', () => ({
  createControlPlane: mocks.createControlPlane,
  createVectorStore: mocks.createVectorStore,
  getEmbedder: mocks.getEmbedder,
}));

vi.mock('../util/billing.js', () => ({
  tenantLimits: mocks.tenantLimits,
}));

vi.mock('@chat-recall/engine/core/logger.js', () => ({
  createLogger: () => ({
    info: mocks.logInfo,
    error: mocks.logError,
    debug: mocks.logDebug,
    warn: vi.fn(),
  }),
}));

import { embedMissingVectors } from './vector-backfill-worker.js';

describe('embedMissingVectors cancellation and ended-pool handling', () => {
  const origProvider = process.env.EMBEDDING_PROVIDER;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.EMBEDDING_PROVIDER = 'openai';
  });

  afterEach(() => {
    if (origProvider === undefined) delete process.env.EMBEDDING_PROVIDER;
    else process.env.EMBEDDING_PROVIDER = origProvider;
  });

  test('exits immediately when signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    const res = await embedMissingVectors({ signal: controller.signal });

    expect(res).toEqual({ embedded: 0, tenants: 0, rewindowed: 0 });
    expect(mocks.createControlPlane).not.toHaveBeenCalled();
    expect(mocks.createVectorStore).not.toHaveBeenCalled();
    expect(mocks.logError).not.toHaveBeenCalled();
  });

  test('stops mid-sweep when signal aborts without processing remaining batches or tenants', async () => {
    const controller = new AbortController();
    const touchedTenants: string[] = [];
    let batchCalls = 0;

    mocks.createControlPlane.mockResolvedValue({
      listTenants: async () => ['t1', 't2'],
    });
    mocks.createVectorStore.mockImplementation(async (_embedder: unknown, opts: { tenant: string }) => {
      touchedTenants.push(opts.tenant);
      return {
        rewindowOversized: async () => ({ rewindowed: 0, windowsAdded: 0 }),
        embedMissing: async () => {
          batchCalls++;
          controller.abort();
          return { embedded: 10, scanned: 10 };
        },
      };
    });

    const res = await embedMissingVectors({ batch: 10, perTenantCap: 50, signal: controller.signal });

    expect(res).toEqual({ embedded: 10, tenants: 1, rewindowed: 0 });
    expect(touchedTenants).toEqual(['t1']);
    expect(batchCalls).toBe(1);
    expect(mocks.logError).not.toHaveBeenCalled();
  });

  test('stops immediately on ended-pool error and logs once at info without error spam', async () => {
    const touchedTenants: string[] = [];

    mocks.createControlPlane.mockResolvedValue({
      listTenants: async () => ['t1', 't2', 't3'],
    });
    mocks.createVectorStore.mockImplementation(async (_embedder: unknown, opts: { tenant: string }) => {
      touchedTenants.push(opts.tenant);
      return {
        rewindowOversized: async () => ({ rewindowed: 0, windowsAdded: 0 }),
        embedMissing: async () => {
          throw new Error('Cannot use a pool after calling end on the pool');
        },
      };
    });

    const res = await embedMissingVectors({ batch: 10 });

    expect(res).toEqual({ embedded: 0, tenants: 0, rewindowed: 0 });
    expect(touchedTenants).toEqual(['t1']);
    expect(mocks.logError).not.toHaveBeenCalled();
    expect(mocks.logInfo).toHaveBeenCalledTimes(1);
  });

  test('stops immediately when cp.listTenants throws ended-pool error', async () => {
    mocks.createControlPlane.mockResolvedValue({
      listTenants: async () => {
        throw new Error('Cannot use a pool after calling end on the pool');
      },
    });

    const res = await embedMissingVectors({ batch: 10 });

    expect(res).toEqual({ embedded: 0, tenants: 0, rewindowed: 0 });
    expect(mocks.createVectorStore).not.toHaveBeenCalled();
    expect(mocks.logError).not.toHaveBeenCalled();
    expect(mocks.logInfo).toHaveBeenCalledTimes(1);
  });
});
