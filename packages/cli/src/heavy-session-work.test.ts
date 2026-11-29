/**
 * The work on a session too large to hold in memory runs on the scan worker, and
 * the result must not depend on the thread that ran it.
 *
 * The collector pings the systemd watchdog from the main thread. A session of
 * 150 MB with 16 subagent transcripts held that thread for 21 s in one build,
 * and the daemon was killed about every 6 minutes. The secret scan and the raw
 * archive of such a session read the files themselves in the worker, so the
 * main thread sends an id and receives the findings or the path of a temp file.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { ScanPool } from './scan-pool.js';

const SESSION_ID = '9b2f6c1e-4d7a-4e83-8a15-3c0d5e7f1a62';
const SECRET = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
const workerBuilt = existsSync(join(fileURLToPath(new URL('.', import.meta.url)), '..', 'dist', 'scan-worker.js'));

let dataDir: string;
let claudeHome: string;
let prevDataDir: string | undefined;
let prevClaudeHome: string | undefined;
let sessionFile: string;

const line = (text: string) => JSON.stringify({
  type: 'user', uuid: 'u', sessionId: SESSION_ID, cwd: '/home/user/code/example',
  timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: text },
}) + '\n';

beforeAll(async () => {
  prevDataDir = process.env.CHAT_RECALL_DATA_DIR;
  prevClaudeHome = process.env.CHAT_RECALL_CLAUDE_HOME;
  dataDir = mkdtempSync(join(tmpdir(), 'cr-heavy-data-'));
  claudeHome = mkdtempSync(join(tmpdir(), 'cr-heavy-home-'));
  process.env.CHAT_RECALL_DATA_DIR = dataDir;
  process.env.CHAT_RECALL_CLAUDE_HOME = claudeHome;

  const { SYNC_CHUNK_BYTES } = await import('./heavy-session-work.js');
  const projDir = join(claudeHome, 'projects', '-home-user-code-example');
  mkdirSync(projDir, { recursive: true });
  const filler = line('x'.repeat(4000));
  const fillerLines = Math.ceil((SYNC_CHUNK_BYTES * 1.5) / filler.length);
  // The secret sits past the first chunk, so its line number depends on the lines counted in chunk one.
  sessionFile = join(projDir, `${SESSION_ID}.jsonl`);
  writeFileSync(sessionFile, filler.repeat(fillerLines) + line(`export GITHUB_TOKEN=${SECRET}`) + filler.repeat(10));
});

afterAll(() => {
  if (prevDataDir === undefined) delete process.env.CHAT_RECALL_DATA_DIR; else process.env.CHAT_RECALL_DATA_DIR = prevDataDir;
  if (prevClaudeHome === undefined) delete process.env.CHAT_RECALL_CLAUDE_HOME; else process.env.CHAT_RECALL_CLAUDE_HOME = prevClaudeHome;
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(claudeHome, { recursive: true, force: true });
});

const handle = () => ({ prefixedId: SESSION_ID, rawId: SESSION_ID, toolId: 'claude' as const, mtime: 1234 });

describe('the secret scan of a chunked session', () => {
  test('finds a secret past the first chunk with its absolute line number', async () => {
    const { scanTranscriptFindingsChunked } = await import('./heavy-session-work.js');
    const findings = await scanTranscriptFindingsChunked(handle());
    const lines = readFileSync(sessionFile, 'utf8').split('\n');
    const secretLine = lines.findIndex((l) => l.includes(SECRET)) + 1;

    expect(findings.length).toBeGreaterThan(0);
    expect(findings.every((f) => f.session_id === SESSION_ID)).toBe(true);
    expect(findings.map((f) => f.line)).toContain(secretLine);
    // The finding carries a masked preview, never the secret.
    expect(JSON.stringify(findings)).not.toContain(SECRET);
  }, 60_000);

  test('a pool of size 0 gives null, so the caller scans inline', async () => {
    const pool = new ScanPool(0);
    expect(await pool.runFindings({ ref: handle(), packVersion: '' })).toBeNull();
    expect(await pool.runArchive({ ref: handle(), packVersion: '' })).toBeNull();
  });

  test.skipIf(!workerBuilt)('the worker returns the findings the inline scan returns', async () => {
    const { scanTranscriptFindingsChunked } = await import('./heavy-session-work.js');
    const inline = await scanTranscriptFindingsChunked(handle());
    const pool = new ScanPool(1);
    try {
      const out = await pool.runFindings({ ref: handle(), packVersion: '' });
      expect(out).not.toBeNull();
      expect(out!.findings).toEqual(inline);
    } finally {
      await pool.close();
    }
  }, 60_000);
});

describe('the raw archive of a streamed session', () => {
  test('is redacted, gzipped and written to a temp file', async () => {
    const { writeStreamedArchive } = await import('./heavy-session-work.js');
    const { redactSecrets } = await import('@chat-recall/engine/core/secret-redactor.js');
    const count = { redactions: 0 };
    const file = await writeStreamedArchive(handle(), (t) => redactSecrets(t, { force: true, count }));
    expect(file).not.toBeNull();
    try {
      const container = JSON.parse(gunzipSync(readFileSync(file!.path)).toString('utf8'));
      expect(container.tool).toBe('claude');
      expect(container.files[0].name).toBe(`${SESSION_ID}.jsonl`);
      expect(container.files[0].text).not.toContain(SECRET);
      expect(count.redactions).toBeGreaterThan(0);
      expect(file!.gzSize).toBeGreaterThan(0);
    } finally {
      rmSync(file!.path, { force: true });
    }
  }, 60_000);

  test('a session with no source to stream gives null', async () => {
    const { writeStreamedArchive } = await import('./heavy-session-work.js');
    expect(await writeStreamedArchive({ prefixedId: 'nope_x', rawId: 'x', toolId: 'unknown-tool' as never }, (t) => t)).toBeNull();
  });

  test.skipIf(!workerBuilt)('the worker writes an archive with the same redactions', async () => {
    const pool = new ScanPool(1);
    try {
      const out = await pool.runArchive({ ref: handle(), packVersion: '' });
      expect(out).not.toBeNull();
      expect(out!.archive).not.toBeNull();
      const container = JSON.parse(gunzipSync(readFileSync(out!.archive!.path)).toString('utf8'));
      expect(container.files[0].text).not.toContain(SECRET);
      expect(out!.redactions).toBeGreaterThan(0);
      rmSync(out!.archive!.path, { force: true });
    } finally {
      await pool.close();
    }
  }, 60_000);
});
