/**
 * The worker moves up to four pages of chunk rows in a pass and merges the search indexes after each page (#95).
 */
import { describe, expect, test } from 'vitest';
import { moveAndMerge } from './search-index-merge.js';

function setUp(pages: Array<{ looked: number; moved: number } | null | Error>) {
  const steps: string[] = [];
  const move = async () => {
    steps.push('move');
    const page = pages.shift() ?? null;
    if (page instanceof Error) throw page;
    return page;
  };
  const merge = async () => {
    steps.push('merge');
    return [{ index: 'tsv', pages: 2 }, { index: 'trgm', pages: 0 }];
  };
  return { steps, move, merge };
}
const page = { looked: 1000, moved: 300 };

describe('the pass of the search indexes', () => {
  test('moves four pages at most, with a merge after each, and gives the sum', async () => {
    const { steps, move, merge } = setUp(Array(9).fill(page));
    expect(await moveAndMerge(move, merge, () => 0)).toEqual([{ index: 'tsv', pages: 8 }, { index: 'trgm', pages: 0 }]);
    expect(steps).toEqual(Array(4).fill(['move', 'merge']).flat());
  });

  test('merges one time when no row is left to move, and when the move fails', async () => {
    for (const first of [null, new Error('the connection ended')]) {
      const { steps, move, merge } = setUp([first, page]);
      expect(await moveAndMerge(move, merge, () => 0)).toEqual([{ index: 'tsv', pages: 2 }, { index: 'trgm', pages: 0 }]);
      expect(steps).toEqual(['move', 'merge']);
    }
  });

  test('starts no other page after 15 s', async () => {
    const { steps, move, merge } = setUp(Array(9).fill(page));
    let at = 0;
    await moveAndMerge(move, merge, () => (at += 8_000));
    expect(steps).toEqual(['move', 'merge', 'move', 'merge']);
  });
});
