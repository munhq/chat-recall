/** One read of the entitlement row answers the plan, the seats and the entitlement of a request. */
import { beforeEach, expect, test, vi } from 'vitest';

const { getEntitlement } = vi.hoisted(() => ({ getEntitlement: vi.fn() }));
vi.mock('../imports.js', async (original) => ({
  ...(await original<typeof import('../imports.js')>()),
  createControlPlane: async () => ({ getEntitlement, setEntitlement: async () => {}, close: async () => {} }),
}));

import { clearEntitlementCache, effectivePlan, tenantLimits } from './billing.js';

beforeEach(() => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
  vi.stubEnv('OPERATOR_TENANTS', '');
  clearEntitlementCache();
  getEntitlement.mockReset().mockResolvedValue({ plan: 'team', status: 'active', seats: 3, currentPeriodEnd: null });
});

test('the plan and the limits of a tenant send one query with cold caches', async () => {
  expect(await effectivePlan('acme')).toBe('team');
  await tenantLimits('acme');
  expect(getEntitlement).toHaveBeenCalledTimes(1);
});

test('a lapsed tenant resolves to free', async () => {
  getEntitlement.mockResolvedValue({ plan: 'team', status: 'canceled', seats: 3, currentPeriodEnd: 1 });
  expect(await effectivePlan('acme')).toBe('free');
});
