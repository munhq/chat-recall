/**
 * The result of the parts of the check `request-budget`. The runs 75322, 75758 and 76467 had no fault. A route had no verdict,
 * because other work kept the machine busy, and the script gave exit 2. desk recorded a failed check and did not queue it again.
 */
import { describe, expect, it } from 'vitest';
import { exitCodeOf, routesToRepeat } from '../../../../test/request-budget/verdict.mjs';

const OPEN_LINE = 'NO VERDICT GET /api/projects/:id/dossier: 16 rounds, the last with 222 ms, 96.4 ms of CPU and 8.4 ms of CPU wait for each request, a server that was busy for 98%, and 93% for other work';
const SLOW_LINE = 'FAIL GET /api/search is over its budget: 210 ms at the 95th percentile with 10000 records';
const passed = { code: 0, text: 'GET /health 1.0\n' };
const open = { code: 75, text: `${OPEN_LINE}\n1 route has no verdict\n` };

describe('the parts of request-budget', () => {
  it('repeats a route that is over its time and a route with no verdict', () => {
    expect([...routesToRepeat([OPEN_LINE, SLOW_LINE, 'GET /health 1.0'])].sort()).toEqual(['GET /api/projects/:id/dossier', 'GET /api/search']);
  });

  it('gives 75 while a route has no verdict, and never a pass', () => {
    expect(exitCodeOf({ results: [passed, open, open], faults: [], open: [OPEN_LINE] })).toBe(75);
  });

  it('passes when the repeat alone gave the verdict', () => {
    expect(exitCodeOf({ results: [passed, open, passed], faults: [], open: [] })).toBe(0);
  });

  it('gives 1 for a fault, also next to a route with no verdict', () => {
    expect(exitCodeOf({ results: [{ code: 1, text: SLOW_LINE }, open], faults: [SLOW_LINE], open: [OPEN_LINE] })).toBe(1);
  });

  it('gives 2 when a part stopped before its end', () => {
    expect(exitCodeOf({ results: [passed, { code: 1, text: 'no fault line' }], faults: [], open: [] })).toBe(2);
    expect(exitCodeOf({ results: [passed, { code: 75, text: 'npm: temporary failure' }], faults: [], open: [] })).toBe(2);
    expect(exitCodeOf({ results: [passed, { code: 2, text: '' }], faults: [], open: [] })).toBe(2);
  });
});
