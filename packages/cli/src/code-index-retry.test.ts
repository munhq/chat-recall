/**
 * A repository whose index failed waits for one interval, also after a restart of the
 * daemon. Each daemon here is a process of its own, so a second one is a restart.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDaemon, makeCodeindex, makeRepo, makeWorkspaceDir, startDaemon } from './test-support/code-index-daemon.js';

const INTERVAL_MS = 180 * 60_000;

describe.skipIf(process.platform === 'win32')('a repository whose index failed', () => {
  let build: string;
  let repo: string;
  let script: string;
  let server: Server;
  let status = 200;
  let work: string;
  let dataDir: string;

  beforeAll(async () => {
    build = mkdtempSync(join(tmpdir(), 'code-index-retry-build-'));
    repo = makeWorkspaceDir();
    server = createServer((req, res) => { req.resume().on('end', () => { res.statusCode = status; res.end('{}'); }); }).listen(0, '127.0.0.1');
    [script] = await Promise.all([buildDaemon(build), makeRepo(repo, 3, 3)]);
  });
  afterAll(() => {
    server?.close();
    for (const d of [build, repo]) if (d) rmSync(d, { recursive: true, force: true });
  });
  beforeEach(() => {
    status = 200;
    work = mkdtempSync(join(tmpdir(), 'code-index-retry-'));
    dataDir = join(work, 'data');
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  const starts = (): number => (existsSync(join(work, 'starts')) ? readFileSync(join(work, 'starts'), 'utf8').split('\n').length - 1 : 0);
  const cursorFile = (): string => join(dataDir, 'code-index-cursor.json');
  const entry = () => JSON.parse(readFileSync(cursorFile(), 'utf8'))[repo];
  const daemon = (mode: 'ok' | 'empty' | 'hang') => startDaemon(script, dataDir, {
    workspaces: [repo],
    server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    bin: makeCodeindex(work, 3, join(work, 'starts'), mode),
    intervalMs: INTERVAL_MS,
  });

  it('is not tried again after a restart, and its reason is on disk', async () => {
    const first = await daemon('empty').done;
    expect(first.result, first.log).toMatchObject({ indexed: 0, failed: 1, retryInMs: INTERVAL_MS });
    expect(first.log).toContain('codeindex returned no files');
    expect(entry().reason).toContain('codeindex returned no files');
    const tried = starts();
    expect(tried).toBeGreaterThan(0);

    const restarted = await daemon('ok').done;
    expect(restarted.result, restarted.log).toMatchObject({ indexed: 0, failed: 0, waiting: 1 });
    expect(restarted.result!.retryInMs).toBeGreaterThan(INTERVAL_MS - 60_000);
    expect(restarted.result!.retryInMs).toBeLessThanOrEqual(INTERVAL_MS);
    expect(starts()).toBe(tried);
  });

  it('is tried again when the interval ends, and a completed index removes the failure', async () => {
    await daemon('empty').done;
    const cursor = JSON.parse(readFileSync(cursorFile(), 'utf8'));
    cursor[repo].failedAt -= INTERVAL_MS;
    writeFileSync(cursorFile(), JSON.stringify(cursor));

    const later = await daemon('ok').done;
    expect(later.result, later.log).toMatchObject({ indexed: 1, failed: 0, waiting: 0 });
    expect(entry().failedAt).toBeUndefined();
    expect(entry().reason).toBeUndefined();
  });

  it('waits also when the daemon ended during the index', async () => {
    const killed = daemon('hang');
    while (starts() === 0) await new Promise((r) => setTimeout(r, 20));
    killed.process.kill('SIGKILL');
    await killed.done;
    expect(entry().reason).toBe('the daemon ended before the index');
    const tried = starts();

    const restarted = await daemon('ok').done;
    expect(restarted.result, restarted.log).toMatchObject({ indexed: 0, waiting: 1 });
    expect(starts()).toBe(tried);
  });

  it('waits when the server did not take the result', async () => {
    status = 503;
    const first = await daemon('ok').done;
    expect(first.result, first.log).toMatchObject({ indexed: 0, failed: 1 });
    expect(entry().reason).toContain('answered 503');
  });
});
