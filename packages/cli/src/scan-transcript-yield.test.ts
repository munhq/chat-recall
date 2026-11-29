/**
 * The scan of an oversized transcript must give the event loop a turn between
 * its chunks.
 *
 * The collector pings the systemd watchdog from a timer. `scanTranscriptFindingsChunked`
 * awaited `readFromOffset` once per 8 MB chunk, and that call settles without a
 * wait for I/O, so the chunks of one 150 MB session ran as a single block of 7 s
 * with no timer in between. Across a session with 16 more files of up to 238 MB
 * the block passed the 5-minute limit of the watchdog, and systemd killed the
 * daemon about every 6 minutes.
 *
 * The test counts the turns of the loop that happen during the scan. The count
 * does not depend on the speed of the machine: one turn per chunk at least.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SESSION_ID = '3f1c2b7e-8d4a-4c11-9a52-6e0d7b1f4a90';
let dataDir: string;
let claudeHome: string;
let prevDataDir: string | undefined;
let prevClaudeHome: string | undefined;

beforeAll(() => {
  prevDataDir = process.env.CHAT_RECALL_DATA_DIR;
  prevClaudeHome = process.env.CHAT_RECALL_CLAUDE_HOME;
  dataDir = mkdtempSync(join(tmpdir(), 'cr-yield-data-'));
  claudeHome = mkdtempSync(join(tmpdir(), 'cr-yield-home-'));
  process.env.CHAT_RECALL_DATA_DIR = dataDir;
  process.env.CHAT_RECALL_CLAUDE_HOME = claudeHome;
});

afterAll(() => {
  if (prevDataDir === undefined) delete process.env.CHAT_RECALL_DATA_DIR; else process.env.CHAT_RECALL_DATA_DIR = prevDataDir;
  if (prevClaudeHome === undefined) delete process.env.CHAT_RECALL_CLAUDE_HOME; else process.env.CHAT_RECALL_CLAUDE_HOME = prevClaudeHome;
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(claudeHome, { recursive: true, force: true });
});

describe('scanTranscriptFindingsChunked', () => {
  test('the event loop turns between the chunks of a large transcript', async () => {
    const { scanTranscriptFindingsChunked, SYNC_CHUNK_BYTES } = await import('./sync-client.js');
    const { listAvailableBackends } = await import('@chat-recall/engine/core/tool-backend.js');
    await import('@chat-recall/engine/core/backends/index.js');

    const projDir = join(claudeHome, 'projects', '-home-user-code-example');
    mkdirSync(projDir, { recursive: true });
    const line = JSON.stringify({
      type: 'user', uuid: 'u', sessionId: SESSION_ID, cwd: '/home/user/code/example',
      timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'x'.repeat(4000) },
    }) + '\n';
    const target = Math.ceil(SYNC_CHUNK_BYTES * 2.5);
    writeFileSync(join(projDir, `${SESSION_ID}.jsonl`), line.repeat(Math.ceil(target / line.length)));

    const ref = listAvailableBackends().find((b) => b.id === 'claude')!
      .listSessions({ previews: false }).find((r) => r.rawId === SESSION_ID)!;
    expect(ref).toBeTruthy();

    let turns = 0;
    let running = true;
    const tick = () => { if (!running) return; turns++; setImmediate(tick); };
    setImmediate(tick);
    await scanTranscriptFindingsChunked(ref);
    running = false;

    // Three chunks: at least one turn of the loop for each of them.
    expect(turns).toBeGreaterThanOrEqual(3);
  }, 60_000);
});
