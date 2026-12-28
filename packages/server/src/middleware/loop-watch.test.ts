import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { startLoopWatch, stopLoopWatch, watchRequest } from './loop-watch.js';

const dir = mkdtempSync(join(tmpdir(), 'loop-watch-'));
afterEach(async () => { await stopLoopWatch(); });

test('a blocked loop names the open request while it is blocked, and leaves out an ended one', async () => {
  const file = join(dir, 'out.log');
  const fd = openSync(file, 'a');
  try {
    startLoopWatch({ fd, blockedMs: 200, beatMs: 20 });
    watchRequest({ method: 'GET', path: '/api/ended', bodyBytes: 0, startedAt: Date.now() })();
    watchRequest({ method: 'POST', path: '/api/held', bodyBytes: 12, startedAt: Date.now() });
    // The thread is up when it reports the block, so the test blocks until a line is there.
    await vi.waitFor(() => {
      const end = Date.now() + 500;
      while (Date.now() < end) { /* holds the loop */ }
      expect(readFileSync(file, 'utf8')).toContain('/api/held');
    }, { timeout: 8_000 });
    const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const line = lines.find((l) => l.openCount === 1);
    expect(line).toMatchObject({ component: 'loop-watch', msg: 'event loop is blocked', open: [{ method: 'POST', path: '/api/held', bodyBytes: 12 }] });
    expect(line.silentMs).toBeGreaterThanOrEqual(200);
  } finally {
    await stopLoopWatch();
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
