import { describe, expect, test } from 'vitest';
import { sizeBatches } from './size-batches.js';

const sizes = (rows: Array<{ size: number }>, max: number) => sizeBatches(rows, max).map((b) => b.map((r) => r.size));

describe('sizeBatches', () => {
  test('keeps the order and starts a batch when the limit is full', () => {
    expect(sizes([{ size: 4 }, { size: 6 }, { size: 1 }, { size: 9 }], 10)).toEqual([[4, 6], [1, 9]]);
  });

  test('gives a row over the limit its own batch', () => {
    expect(sizes([{ size: 1 }, { size: 50 }, { size: 1 }], 10)).toEqual([[1], [50], [1]]);
  });

  test('gives no batch for no rows', () => {
    expect(sizeBatches([])).toEqual([]);
  });
});
