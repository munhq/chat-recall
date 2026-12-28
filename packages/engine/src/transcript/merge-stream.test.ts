/** The merge by stream gives the JSON that mergeContainer gives. */
import { describe, test, expect } from 'vitest';
import { gzipSync, gunzipSync } from 'node:zlib';
import { mergeContainer, type RawContainer } from './index.js';
import { mergedArchive } from './merge-stream.js';

const rec = (id: string, extra = '') => JSON.stringify({ uuid: id, type: 'user', message: { content: `say "${id}"\n${extra}` } });
const box = (files: Record<string, string>, tool = 'claude', mtime = 1000): RawContainer =>
  ({ v: 1, tool: tool as RawContainer['tool'], mtime, files: Object.entries(files).map(([name, text]) => ({ name, text })) });
const lines = (...l: string[]) => `${l.join('\n')}\n`;

async function merge(stored: RawContainer, current: RawContainer): Promise<string | null> {
  const bytes = (c: RawContainer) => async () => gzipSync(JSON.stringify(c));
  const out = await mergedArchive({ stored: bytes(stored), current: bytes(current) });
  if (!out) return null;
  const chunks: Buffer[] = [];
  for await (const b of out.bytes) chunks.push(b);
  const json = gunzipSync(Buffer.concat(chunks)).toString('utf-8');
  expect(out.size()).toBe(Buffer.byteLength(json));
  return json;
}

const title = JSON.stringify({ type: 'ai-title', title: 'old' });
const CASES: Record<string, [RawContainer, RawContainer]> = {
  'a part that another device holds': [box({ m: lines(rec('a'), rec('b'), title, rec('b'), rec('c')) }), box({ m: lines(rec('c'), rec('d'), rec('d'), rec('e')) }, 'claude', 2000)],
  'a line that was not complete': [box({ m: `${lines(rec('a'), rec('b'))}${rec('c').slice(0, 20)}` }), box({ m: lines(rec('b'), rec('c')) })],
  'a text with blank lines and no last newline': [box({ m: `${rec('a')}\n\n  \n${rec('b')}` }), box({ m: `\n${rec('b')}\n${rec('z')}` })],
  'files that one side has, or that did not change': [
    box({ m: lines(rec('a')), 'subagents/x.jsonl': lines(rec('x')), same: lines(rec('s')), grew: lines(rec('g')) }),
    box({ m: lines(rec('b')), same: lines(rec('s')), grew: `${rec('g')}\n${rec('h')}`, 'subagents/y.jsonl': rec('y'), 'subagents/z.jsonl': '' }),
  ],
  'a tool with one file that is written whole': [box({ m: 'a longer text\nof two lines', n: 'x' }, 'cursor'), box({ m: 'short', n: 'longer' }, 'cursor')],
  'a large pair': [box({ m: lines(...Array.from({ length: 4000 }, (_, i) => rec(`s${i}`, 'x'.repeat(i % 300)))) }), box({ m: lines(...Array.from({ length: 4000 }, (_, i) => rec(`s${i + 2000}`, 'x'.repeat(i % 300)))) })],
};

describe('mergedArchive', () => {
  test.each(Object.keys(CASES))('%s', async (name) => {
    const [stored, current] = CASES[name];
    const want = mergeContainer(stored, current);
    expect(want.recovered).toBeGreaterThan(0);
    expect(await merge(stored, current)).toBe(JSON.stringify(want.container));
  });

  test('gives null when the new side holds each record, or when a side cannot be read', async () => {
    expect(await merge(box({ m: lines(rec('a'), title) }), box({ m: lines(rec('a'), rec('b')) }))).toBeNull();
    const cut = async () => gzipSync(JSON.stringify(CASES['a large pair'][0])).subarray(0, 5000);
    const good = async () => gzipSync(JSON.stringify(CASES['a large pair'][1]));
    expect(await mergedArchive({ stored: cut, current: good })).toBeNull();
    expect(await mergedArchive({ stored: good, current: cut })).toBeNull();
  });

  test('a line too long to parse stays, from each side, one time', async () => {
    const long = (c: string) => JSON.stringify({ uuid: c, text: c.repeat(17 * 1024 * 1024) });
    const [a, b, c] = ['a', 'b', 'c'].map(long);
    const json = await merge(box({ m: lines(a, rec('1'), b) }), box({ m: lines(b, rec('2'), c) }));
    expect((JSON.parse(json!) as RawContainer).files[0].text === lines(a, rec('1'), b, rec('2'), c)).toBe(true);
  });
});
