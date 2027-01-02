/** #60: the words of a long query that select its candidates. */
import { describe, expect, test, vi } from 'vitest';
import { cachedSample, estimatedMatches, selectiveTerms, startPercent, widerPercent, type WordSample } from './fts-terms.js';

// 1,000 sampled chunks of a corpus of 300,000.
const sample = (total = 300_000): WordSample => ({
  chunks: 1000, total, words: ['failov', 'issu', 'work', 'worker'], counts: [4, 300, 500, 100],
  times: Array.from({ length: 99 }, (_, i) => 1000 - i),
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

describe('startPercent (#95)', () => {
  test('a common word starts at the percent that holds two times the cap', () => {
    // 'issu' has 90,000 chunks, so 6,300 of them are in the newest 7%.
    for (const word of ['issu', 'issue', 'issues']) expect(startPercent([word], false, sample())).toBe(7);
  });
  test('all the words have the matches of the rarest, and any word has those of the most common', () => {
    expect(startPercent(['working', 'issue'], true, sample())).toBe(7);
    expect(startPercent(['working', 'issue'], false, sample())).toBe(4);
  });
  test('a stop word or an unknown word does not change the start', () => {
    expect(startPercent(['the', 'issue', 'pgbouncer'], true, sample())).toBe(7);
  });
  test('a rare word, an unknown word, no word and a small corpus have no start', () => {
    for (const words of [['failover'], ['pgbouncer'], ['the'], []]) expect(startPercent(words, false, sample())).toBeUndefined();
    expect(startPercent(['work'], false, sample(3000))).toBeUndefined();
  });
  test('a word with a y has the stem with an i', () => {
    expect(startPercent(['library'], false, { ...sample(), words: ['librari'], counts: [300] })).toBe(7);
  });
});

describe('estimatedMatches (#95)', () => {
  test('all the words bound the matches by the rarest one, and any word by the most common one', () => {
    const [rare, common] = [estimatedMatches(['issue'], false, sample())!, estimatedMatches(['working'], false, sample())!];
    expect(rare).toBeLessThan(common);
    expect(estimatedMatches(['working', 'issue'], true, sample())).toBe(rare);
    expect(estimatedMatches(['working', 'issue'], false, sample())).toBe(common);
    expect(estimatedMatches(['pgbouncer'], false, sample())).toBeUndefined();
  });
});

describe('widerPercent (#95)', () => {
  test('the count of the first part gives the size of the next part', () => {
    // 2,400 matches in the newest 18% are 6,000 in the newest 45%.
    expect(widerPercent(18, 2400)).toBe(45);
    expect(widerPercent(4, 2999)).toBe(9);
  });
  test('few matches, or none, give all times', () => {
    expect(widerPercent(18, 2000)).toBeUndefined();
    expect(widerPercent(1, 0)).toBeUndefined();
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
  test('a new process takes the shared copy, and loads a new sample only when the copy is an hour old (#95)', async () => {
    const hour = 60 * 60 * 1000;
    const kept = new Map<string, string>();
    const shared = { get: async (k: string) => kept.get(k) ?? null, set: async (k: string, v: string) => kept.set(k, v) };
    const secret = 'postgres://app:word@db/one';
    expect((await cachedSample(secret, async () => sample(5), 0, shared)).total).toBe(5);
    expect([...kept.keys()].join()).not.toContain('word@');
    // Another process has an empty memory: a new copy of the module.
    vi.resetModules();
    const other = await import('./fts-terms.js');
    let loads = 0;
    const load = async () => { loads++; return sample(6); };
    expect((await other.cachedSample(secret, load, hour - 1, shared)).total).toBe(5);
    expect(loads).toBe(0);
    expect((await other.cachedSample(secret, load, hour, shared)).total).toBe(5);
    expect(loads).toBe(1);
    expect((await other.cachedSample(secret, load, hour + 1, shared)).total).toBe(6);
  });
  test('a shared copy that is damaged, or a Redis that is down, gives a load', async () => {
    const answers = [async () => '{"at":1}', async () => 'no json', async () => { throw new Error('down'); }];
    for (const [i, get] of answers.entries()) {
      const shared = { get, set: async () => { throw new Error('down'); } };
      expect((await cachedSample(`d${i}`, async () => sample(7), 0, shared)).total).toBe(7);
    }
  });
  test('a first load that fails is tried again', async () => {
    await expect(cachedSample('f', async () => { throw new Error('down'); }, 0)).rejects.toThrow('down');
    expect((await cachedSample('f', async () => sample(3), 1)).total).toBe(3);
  });
});
