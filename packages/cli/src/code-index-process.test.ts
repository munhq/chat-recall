import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { indexInProcess, indexSharesCgroup, MAX_RESULT_BYTES } from './code-index-process.js';

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'code-index-process-')); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
/** Run a child whose body is `code`; `out` is the result file. */
function run(code: string, timeoutMs?: number) {
  const script = join(dir, `child-${n++}.cjs`);
  writeFileSync(script, `const fs = require('node:fs'); const out = process.argv[4];\n${code}`);
  return indexInProcess({ workspace: '/repo', binPath: 'codeindex', script, timeoutMs });
}

describe('indexInProcess', () => {
  it('gives the bytes of the result', async () => {
    const r = await run(`fs.writeFileSync(out, JSON.stringify({ ws: process.argv[2] }));`);
    expect(r.ok && r.body.toString()).toBe('{"ws":"/repo"}');
  });

  it('gives the reason that the child wrote', async () => {
    expect(await run(`console.error('a warning'); console.error('code-index: no files'); process.exitCode = 1;`)).toEqual({ ok: false, reason: 'no files' });
  });

  it('gives a reason for a child that ends with no message, no result or no time left', async () => {
    const [exit, noFile, slow] = await Promise.all([
      run(`process.exit(3);`), run(``), run(`setInterval(() => {}, 1000);`, 300),
    ]);
    expect(exit).toEqual({ ok: false, reason: 'the index process ended with exit code 3' });
    expect(noFile).toMatchObject({ ok: false, reason: expect.stringContaining('the result was not read') });
    expect(slow).toMatchObject({ ok: false, reason: expect.stringContaining('no result after') });
  });

  it('does not read a result that the server refuses', async () => {
    expect(await run(`fs.writeFileSync(out, Buffer.alloc(${MAX_RESULT_BYTES + 1}));`)).toMatchObject({ ok: false, reason: expect.stringContaining('above the 16 MB') });
  });

  it('keeps the stdin of the child open while it runs', async () => {
    const r = await run(`let ended = false; process.stdin.on('end', () => { ended = true; }).resume();
      setTimeout(() => { fs.writeFileSync(out, String(ended)); process.exit(0); }, 100);`);
    expect(r.ok && r.body.toString()).toBe('false');
  });

  it('tells the guard that a child shares the cgroup only while it runs', async () => {
    const running = run(`setTimeout(() => fs.writeFileSync(out, '1'), 300);`);
    const seen: boolean[] = [];
    const timer = setInterval(() => seen.push(indexSharesCgroup()), 20);
    await running;
    clearInterval(timer);
    // With a scope the child has a cgroup of its own and the flag stays false.
    if (seen.includes(true)) expect(seen.filter(Boolean).length).toBeGreaterThan(1);
    expect(indexSharesCgroup()).toBe(false);
  });
});
