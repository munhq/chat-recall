import { describe, expect, test } from 'vitest';
import { gunzipSync } from 'node:zlib';
import { gzipParts } from './gzip-parts.js';

async function packed(parts: string[]): Promise<Buffer> {
  const out: Buffer[] = [];
  for await (const piece of gzipParts((async function* () { yield* parts; })())) out.push(piece);
  return Buffer.concat(out);
}

describe('gzipParts', () => {
  test('gives one gzip stream with the parts in their order', async () => {
    const parts = Array.from({ length: 11 }, (_, i) => `${i} é ${'a line of text\n'.repeat(i * 3_000)}`);
    const bytes = await packed(parts);
    expect(gunzipSync(bytes).toString()).toBe(parts.join(''));
    expect(bytes.length).toBeLessThan(parts.join('').length / 10);
  });

  test('gives a valid stream with no part and with an empty part', async () => {
    expect(gunzipSync(await packed([])).toString()).toBe('');
    expect(gunzipSync(await packed(['', 'a', ''])).toString()).toBe('a');
  });

  test('gives the error of its source', async () => {
    const broken = (async function* () { yield 'a'; throw new Error('the read failed'); })();
    await expect((async () => { for await (const _ of gzipParts(broken)) { /* read */ } })()).rejects.toThrow('the read failed');
  });
});
