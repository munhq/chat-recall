/**
 * The index of a repository with 20,000 commits and 10,000 files ends with its result,
 * and the daemon stays under 300 MB. Before, the collector ran in the daemon and started
 * one `git show` for each AI commit: the same repository did not end in 55 s.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDaemon, makeCodeindex, makeRepo, makeWorkspaceDir, startDaemon } from './test-support/code-index-daemon.js';

const COMMITS = 20_000;
const FILES = 10_000;
const LIMIT_MB = 300;

// A script with a shebang does not start as a binary on Windows.
describe.skipIf(process.platform === 'win32')('the code index of a large repository', () => {
  let work: string;
  let repo: string;
  let script: string;
  let server: Server;
  const bodies: Buffer[] = [];

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), 'code-index-memory-'));
    repo = makeWorkspaceDir();
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (d: Buffer) => chunks.push(d)).on('end', () => { bodies.push(Buffer.concat(chunks)); res.end('{"ok":true}'); });
    }).listen(0, '127.0.0.1');
    [script] = await Promise.all([buildDaemon(work), makeRepo(repo, COMMITS, FILES)]);
  }, 60_000);

  afterAll(() => {
    server?.close();
    for (const d of [work, repo]) if (d) rmSync(d, { recursive: true, force: true });
  });

  it(`keeps the daemon under ${LIMIT_MB} MB and ends with its result`, async () => {
    const dataDir = join(work, 'data');
    const { result, peakMb, log } = await startDaemon(script, dataDir, {
      workspaces: [repo],
      server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      bin: makeCodeindex(work, FILES, join(work, 'starts')),
      intervalMs: 180 * 60_000,
    }).done;

    expect(result, log).toMatchObject({ indexed: 1, failed: 0, waiting: 0, retryInMs: null });
    expect(peakMb).toBeGreaterThan(0);
    expect(peakMb).toBeLessThan(LIMIT_MB);

    expect(bodies).toHaveLength(1);
    const sent = JSON.parse(bodies[0].toString('utf8'));
    expect(sent.project.rootPath).toBe(repo);
    expect(sent.project.fileCount).toBe(FILES);
    expect(sent.project.health.totalCommits).toBe(COMMITS);
    expect(sent.project.health.aiCommits).toBe(COMMITS / 2);
    // Commit 0 adds each file, and commits i and 10,000 + i change file i.
    expect(sent.hotspots.length).toBeGreaterThan(0);
    for (const h of sent.hotspots) expect(h.churn).toBe(3);
    expect(sent.project.map.fileEdges.length).toBeGreaterThan(0);

    const cursor = JSON.parse(readFileSync(join(dataDir, 'code-index-cursor.json'), 'utf8'));
    expect(cursor[repo].at).toBeGreaterThan(0);
    expect(cursor[repo].failedAt).toBeUndefined();
  }, 60_000);
});
