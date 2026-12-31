import { expect, test } from 'vitest';
import { fillPeriods, formatTokens, periodStart, periodStarts } from './usage-periods';

const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();

test('a day starts at local midnight and a week on Monday', () => {
  expect(periodStart('day', at(2026, 12, 30, 15, 20))).toBe(at(2026, 12, 30));
  expect(periodStart('hour', at(2026, 12, 30, 15, 20))).toBe(at(2026, 12, 30, 15));
  expect(periodStart('week', at(2026, 12, 30, 15))).toBe(at(2026, 12, 28));
  expect(periodStart('week', at(2027, 1, 3, 23))).toBe(at(2026, 12, 28));
});

test('days stay at local midnight over a whole year', () => {
  const days = periodStarts('day', 366, at(2026, 12, 30, 12));
  expect(new Set(days).size).toBe(366);
  for (const d of days) expect(periodStart('day', d)).toBe(d);
});

test('a month starts on its first day, and twelve months have no gap', () => {
  const months = periodStarts('month', 12, at(2026, 12, 31, 12));
  expect(months).toEqual(Array.from({ length: 12 }, (_, i) => at(2026, i + 1, 1)));
});

test('each value goes to its period, and an empty period stays', () => {
  const starts = periodStarts('day', 3, at(2026, 12, 30, 12));
  const got = fillPeriods(starts, [{ at: at(2026, 12, 30), n: 2 }, { at: at(2026, 12, 28), n: 1 }, { at: at(2026, 12, 1), n: 9 }]);
  expect(got.map((p) => p.value?.n ?? null)).toEqual([1, null, 2]);
});

test('token counts are short', () => {
  expect([0, 999, 1500, 999_960, 2_340_000, 207_400_000_000].map(formatTokens)).toEqual(['0', '999', '1.5K', '1M', '2.3M', '207B']);
});
