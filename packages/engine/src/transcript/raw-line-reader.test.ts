/** The archive reader gives the lines that a parse of the whole archive gives, for each place where a chunk can end. */
import { describe, test, expect } from 'vitest';
import { gzipSync, gunzipSync } from 'node:zlib';
import { scanArchive, readRawContainer, repairedArchive, unescapeLine, repairContainer, type RawContainer } from './index.js';
import { envelopeMessages } from './envelope-stream.js';

const NASTY = ['a\\', 'quote " and \\" done', 'tab\tnew', '☃ 𝔘nicode', '\\n is not a newline', '', '{"files":[{"name":"x","text":"y"}]}', '\u2028', '\ud800 alone'];
const text = (n: number) => Array.from({ length: n }, (_, i) => NASTY[i % NASTY.length].repeat(1 + (i * 7919) % 23)).join('\n');
const gz = (c: unknown) => gzipSync(JSON.stringify(c));

async function lines(bytes: Uint8Array, lineMaxChars?: number) {
  const files: Array<{ name: string; lines: Array<string | null> }> = [];
  const header = await scanArchive(bytes, (t) => {
    if (t.kind === 'file') files.push({ name: t.name, lines: [] });
    if (t.kind === 'line') files.at(-1)!.lines.push(unescapeLine(t.escaped));
    if (t.kind === 'long' && t.end) files.at(-1)!.lines.push(null);
  }, { lineMaxChars });
  return { header, files };
}

describe('scanArchive', () => {
  test('gives each line of each file, across the chunks of the unzip', async () => {
    const c = { v: 1, tool: 'claude', mtime: 1760000000000, files: [{ name: 'main.jsonl', text: text(9000) }, { name: 'subagents/a "b".jsonl', text: '' }, { name: 'z.jsonl', text: `${text(4000)}\n` }], srcHash: 'x', mergeVersion: 2 };
    expect(JSON.stringify(c).length).toBeGreaterThan(3 * 256 * 1024);
    const got = await lines(gz(c));
    expect(got.header).toEqual({ tool: 'claude', mtime: 1760000000000 });
    // A lone surrogate becomes the replacement character in UTF-8, in both ways.
    const parsed = JSON.parse(gunzipSync(gz(c)).toString('utf-8')) as RawContainer;
    expect(got.files).toEqual(parsed.files.map((f) => ({ name: f.name, lines: f.text.split('\n') })));
    expect(await readRawContainer(gz(c))).toEqual(parsed);
  });

  test('each shift of the text by one character gives the same lines', async () => {
    for (let pad = 0; pad < 12; pad++) {
      const body = `${'x'.repeat(256 * 1024 - 60 + pad)}\\\\"\n\\n"\n☃`;
      const c = { v: 1, tool: 'codex', mtime: 1, files: [{ name: 'm.jsonl', text: body }] };
      expect((await lines(gz(c))).files[0].lines).toEqual(body.split('\n'));
    }
  });

  test('a line above the limit is one null, and the lines after it stay in their place', async () => {
    const c = { v: 1, tool: 'claude', mtime: 1, files: [{ name: 'm.jsonl', text: `one\n${'y'.repeat(900_000)}\nthree` }] };
    expect((await lines(gz(c), 1000)).files[0].lines).toEqual(['one', null, 'three']);
  });

  test('bytes that are no complete archive give null', async () => {
    const whole = gz({ v: 1, tool: 'claude', mtime: 1, files: [{ name: 'm.jsonl', text: text(500) }] });
    for (const bad of [whole.subarray(0, whole.length - 30), Buffer.from('not gzip'), gz({ v: 2, files: [] }), gz({ v: 1 }), gz([1]), gzipSync('{"v":1,"files":[{"name":"a","text":"b')]) {
      expect((await lines(bad)).header).toBeNull();
      expect(await readRawContainer(bad)).toBeNull();
    }
  });

  test('a failed read is an error and not a corrupt archive', async () => {
    async function* broken() { yield gz({ v: 1, files: [] }).subarray(0, 5); throw new Error('the bucket went away'); }
    await expect(scanArchive(broken(), () => {})).rejects.toThrow('the bucket went away');
    await expect(readRawContainer(broken())).rejects.toThrow('the bucket went away');
  });
});

test('repairedArchive repairs the lines that repairContainer repairs, and keeps every other byte', async () => {
  const broken = String.raw`{"type":"user","message":{"content":"curl -H \"Authorization: Bearer [REDACTED:auth-header]" fails"}}`;
  const long = JSON.stringify({ type: 'user', message: { content: 'z'.repeat(700_000) } });
  const c: RawContainer = { v: 1, tool: 'claude', mtime: 5, files: [{ name: 'm.jsonl', text: `${text(3000)}\n${broken}\n${long}\n` }, { name: 'notes.txt', text: broken }] };
  const fixed = repairedArchive(gz(c));
  const out: Uint8Array[] = [];
  for await (const b of fixed.bytes) out.push(b);
  const json = gunzipSync(Buffer.concat(out)).toString('utf-8');
  const want = repairContainer(JSON.parse(gunzipSync(gz(c)).toString('utf-8')) as RawContainer);
  expect(want.repaired).toBe(1);
  expect(json).toBe(JSON.stringify(want.container));
  expect(fixed.size()).toBe(Buffer.byteLength(json));
});

test('envelopeMessages gives each message, whatever the size of a piece', async () => {
  const env = { v: 6, note: 'messages', messages: [{ content: 'a "b" ]}', toolCalls: [{ input: { messages: [{ x: 1 }] } }] }, { content: 'c\\' }], subagents: [{ messages: [{ content: 'no' }] }], o: 3 };
  for (const size of [1, 2, 7, 1000]) {
    async function* pieces() { const s = JSON.stringify(env); for (let i = 0; i < s.length; i += size) yield s.slice(i, i + size); }
    const got = [];
    for await (const m of envelopeMessages(pieces())) got.push(m);
    expect(got).toEqual(env.messages);
  }
});
