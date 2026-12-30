import { describe, test, expect } from 'vitest';
import { FREE_PLAN_DEFAULTS, freePlanFacts, freePlanSummary } from './free-plan.js';

describe('the Free plan sentence', () => {
  test('states the default limits', () => {
    expect(freePlanSummary()).toBe('sync on 2 machines and search over the last 30 days');
  });

  test('states the limits that the server sends', () => {
    expect(freePlanSummary({ machines: 1, searchDays: 45 })).toBe('sync on 1 machine and search over the last 45 days');
  });

  test('an older server that sends no limits gives the defaults', () => {
    const dflt = { machines: FREE_PLAN_DEFAULTS.machines, searchDays: FREE_PLAN_DEFAULTS.searchDays };
    for (const v of [undefined, null, {}, { machines: 'x', searchDays: 0 }]) expect(freePlanFacts(v)).toEqual(dflt);
  });
});
