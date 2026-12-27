/** #60: the words of a long query that select its candidates. */
import { describe, expect, test } from 'vitest';
import { cachedSample, selectiveTerms, type WordSample } from './fts-terms.js';

// 1,000 sampled chunks of a corpus of 300,000.
const sample = (total = 300_000): WordSample => ({
  chunks: 1000, total, words: ['failov', 'issu', 'work', 'worker'], counts: [4, 300, 500, 100],
});
const q = (...stems: string[]) => stems.map((s) => ({ term: s, tsquery: s === 'the' ? '' : `'${s}':*` }));

describe('selectiveTerms (#60)', () => {
  test('the common words leave, and the rare words stay in the order of the query', () => {
    expect(selectiveTerms(q('work', 'pgbouncer', 'issu', 'failov', 'replica'), sample())).toEqual(['pgbouncer', 'failov', 'replica']);
  });
  test('a prefix counts every word that it matches', () => {
    // 'work' matches 'work' and 'worker': 600 of 1,000. 'issu' is rarer.
    expect(selectiveTerms(q('work', 'issu'), sample())).toEqual(['issu']);
  });
  test('the rarest word stays when it is over the cap by itself', () => {
    expect(selectiveTerms(q('the', 'work'), sample())).toEqual(['work']);
  });
  test('a corpus under the cap keeps every word', () => {
    expect(selectiveTerms(q('work', 'issu', 'failov'), sample(3000))).toEqual(['work', 'issu', 'failov']);
  });
  test('a term with two stems has the frequency of its rarest stem', () => {
    expect(selectiveTerms([{ term: 'work_failover:*', tsquery: "'work':* <-> 'failov':*" }, ...q('issu')], sample())).toEqual(['work_failover:*']);
  });
});

describe('cachedSample (#60)', () => {
  test('after the hour the old sample answers while the new one loads, and a failed load keeps it', async () => {
    const hour = 60 * 60 * 1000;
    const old = sample(1); const next = sample(2);
    expect(await cachedSample('k', async () => old, 0)).toBe(old);
    expect(await cachedSample('k', async () => next, hour - 1)).toBe(old);
    expect(await cachedSample('k', async () => { throw new Error('down'); }, hour)).toBe(old);
    expect(await cachedSample('k', async () => next, 2 * hour)).toBe(old);
    expect(await cachedSample('k', async () => old, 2 * hour + 1)).toBe(next);
  });
  test('a first load that fails is tried again', async () => {
    await expect(cachedSample('f', async () => { throw new Error('down'); }, 0)).rejects.toThrow('down');
    expect((await cachedSample('f', async () => sample(3), 1)).total).toBe(3);
  });
});
