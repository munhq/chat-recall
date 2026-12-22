/**
 * Unit tests for cooperative AbortSignal cancellation and ended-pool fail-fast
 * across sweepSyntheticRetention, sweepUserRetention, and sweepLapsedRetention.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const logInfo = vi.fn();
const logWarn = vi.fn();
const logError = vi.fn();

const mockState = {
  syntheticItems: [] as Array<{ id: string; mtime: number }>,
  listItemsImpl: null as null | ((...args: unknown[]) => Promise<Array<{ id: string; mtime: number }>>),
  purgeSessionImpl: null as null | ((id: string) => Promise<void>),
  getTenantSettingImpl: null as null | ((tenant: string, key: string) => Promise<string | null>),
  listTenantsImpl: null as null | (() => Promise<string[]>),
  listLapsedTenantsImpl: null as null | (() => Promise<Array<{ tenant: string; lapsedAt: number; status: string }>>),
  purged: [] as string[],
};

vi.mock('@chat-recall/engine/core/logger.js', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: logInfo,
    warn: logWarn,
    error: logError,
  }),
}));

vi.mock('@chat-recall/engine/core/store/tenant-context.js', () => ({
  runWithTenant: async (_t: string, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('../imports.js', () => ({
  createControlPlane: async () => ({
    listTenants: async () => (mockState.listTenantsImpl ? mockState.listTenantsImpl() : ['t1', 't2']),
    getTenantSetting: async (tenant: string, key: string) =>
      mockState.getTenantSettingImpl ? mockState.getTenantSettingImpl(tenant, key) : '7',
    listLapsedTenants: async () =>
      mockState.listLapsedTenantsImpl
        ? mockState.listLapsedTenantsImpl()
        : [
            { tenant: 'lapsed-1', lapsedAt: 1_000, status: 'canceled' },
            { tenant: 'lapsed-2', lapsedAt: 2_000, status: 'canceled' },
          ],
    hasSyncActivity: async () => false,
    close: async () => {},
  }),
  createStore: async () => ({
    listItems: async (...args: unknown[]) =>
      mockState.listItemsImpl ? mockState.listItemsImpl(...args) : mockState.syntheticItems,
    purgeSession: async (id: string) => {
      if (mockState.purgeSessionImpl) return mockState.purgeSessionImpl(id);
      mockState.purged.push(id);
    },
    close: async () => {},
  }),
}));

const ORIG = {
  synthetic: process.env.SYNTHETIC_TENANTS,
  syntheticDays: process.env.SYNTHETIC_RETENTION_DAYS,
  lapsedDays: process.env.LAPSED_RETENTION_DAYS,
  lapsedApply: process.env.LAPSED_RETENTION_APPLY,
  stripe: process.env.STRIPE_SECRET_KEY,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockState.purged = [];
  mockState.listItemsImpl = null;
  mockState.purgeSessionImpl = null;
  mockState.getTenantSettingImpl = null;
  mockState.listTenantsImpl = null;
  mockState.listLapsedTenantsImpl = null;
  mockState.syntheticItems = [
    { id: 'old-1', mtime: 1 },
    { id: 'old-2', mtime: 2 },
    { id: 'old-3', mtime: 3 },
  ];
  process.env.SYNTHETIC_TENANTS = 'syn-1,syn-2';
  process.env.SYNTHETIC_RETENTION_DAYS = '7';
  process.env.LAPSED_RETENTION_DAYS = '30';
  process.env.LAPSED_RETENTION_APPLY = '1';
  process.env.STRIPE_SECRET_KEY = 'sk_test_shutdown';
});

afterEach(() => {
  for (const [k, v] of [
    ['SYNTHETIC_TENANTS', ORIG.synthetic],
    ['SYNTHETIC_RETENTION_DAYS', ORIG.syntheticDays],
    ['LAPSED_RETENTION_DAYS', ORIG.lapsedDays],
    ['LAPSED_RETENTION_APPLY', ORIG.lapsedApply],
    ['STRIPE_SECRET_KEY', ORIG.stripe],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('retention sweep shutdown behavior', () => {
  test('all sweeps exit cleanly when AbortSignal is already aborted', async () => {
    const { sweepSyntheticRetention, sweepUserRetention, sweepLapsedRetention } = await import('./retention.js');
    const ac = new AbortController();
    ac.abort();

    expect(await sweepSyntheticRetention({ signal: ac.signal })).toEqual([]);
    expect(await sweepUserRetention({ tenants: ['t1', 't2'], signal: ac.signal })).toEqual([]);
    expect(await sweepLapsedRetention({ signal: ac.signal })).toEqual({ cutoff: null, dryRun: true, tenants: [] });
    expect(mockState.purged).toEqual([]);
    expect(logError).not.toHaveBeenCalled();
  });

  test('sweepSyntheticRetention stops mid-batch on abort and logs no errors', async () => {
    const { sweepSyntheticRetention } = await import('./retention.js');
    const ac = new AbortController();
    mockState.purgeSessionImpl = async (id: string) => {
      mockState.purged.push(id);
      ac.abort();
    };

    const res = await sweepSyntheticRetention({ signal: ac.signal });
    expect(mockState.purged).toEqual(['old-1']);
    expect(res).toEqual([{ tenant: 'syn-1', purged: 1 }]);
    expect(logError).not.toHaveBeenCalled();
  });

  test('sweepSyntheticRetention stops immediately on pool-ended error and logs once at info', async () => {
    const { sweepSyntheticRetention } = await import('./retention.js');
    let attempts = 0;
    mockState.purgeSessionImpl = async () => {
      attempts++;
      throw new Error('Cannot use a pool after calling end on the pool');
    };

    await sweepSyntheticRetention();
    expect(attempts).toBe(1);
    expect(logInfo).toHaveBeenCalledTimes(1);
    expect(logError).not.toHaveBeenCalled();
  });

  test('sweepUserRetention stops immediately on pool-ended error and logs once at info', async () => {
    const { sweepUserRetention } = await import('./retention.js');
    let attempts = 0;
    mockState.purgeSessionImpl = async () => {
      attempts++;
      throw new Error('Cannot use a pool after calling end on the pool');
    };

    await sweepUserRetention({ tenants: ['t1', 't2'] });
    expect(attempts).toBe(1);
    expect(logInfo).toHaveBeenCalledTimes(1);
    expect(logError).not.toHaveBeenCalled();
  });

  test('sweepLapsedRetention stops immediately on pool-ended error and logs once at info', async () => {
    const { sweepLapsedRetention } = await import('./retention.js');
    let attempts = 0;
    mockState.purgeSessionImpl = async () => {
      attempts++;
      throw new Error('Cannot use a pool after calling end on the pool');
    };

    await sweepLapsedRetention();
    expect(attempts).toBe(1);
    expect(logInfo).toHaveBeenCalledTimes(1);
    expect(logError).not.toHaveBeenCalled();
  });

  test('sweepLapsedRetention stops mid-batch on abort and logs no errors', async () => {
    const { sweepLapsedRetention } = await import('./retention.js');
    const ac = new AbortController();
    mockState.purgeSessionImpl = async (id: string) => {
      mockState.purged.push(id);
      ac.abort();
    };

    const res = await sweepLapsedRetention({ signal: ac.signal });
    expect(mockState.purged).toEqual(['old-1']);
    expect(res.tenants).toHaveLength(1);
    expect(res.tenants[0].purged).toBe(1);
    expect(logError).not.toHaveBeenCalled();
  });
});
