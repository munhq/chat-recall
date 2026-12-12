/**
 * `chat-recall scan` reads the transcripts of this machine and reports each key once, masked,
 * with the transcripts that hold it. The key in these tests is the example key of the AWS docs.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { scanFileForKeys, scanLocalTranscripts } from './local-scan.js';
import { transcriptFilesInHome } from './home-discovery.js';

const KEY = 'AKIAIOSFODNN7EXAMPLE';
let root: string;
const put = (rel: string, body: string) => {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body);
  return p;
};
const line = (text: string) => `${JSON.stringify({ type: 'user', message: { content: text } })}\n`;
const discover = () => ({ plat: 'linux' as const, env: { XDG_CONFIG_HOME: root, HOME: root } as NodeJS.ProcessEnv, includeRunning: false });

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cr-local-scan-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('chat-recall scan', () => {
  test('one key in two Claude Code sessions is one row that names both, masked to its last 4', async () => {
    put('.claude/projects/-proj/aaaaaaaa-1111-2222-3333-444444444444.jsonl', line(`export AWS key ${KEY} please`));
    put('.claude/projects/-proj/bbbbbbbb-1111-2222-3333-444444444444.jsonl', line(`use ${KEY} again`));
    put('.claude/projects/-proj/cccccccc-1111-2222-3333-444444444444.jsonl', line('no secret here'));

    const r = await scanLocalTranscripts({ discover: discover() });
    expect(r.filesScanned).toBe(3);
    const aws = r.keys.filter((k) => k.rule === 'aws-access-token');
    expect(aws).toHaveLength(1);
    expect(aws[0]!.severity).toBe('critical');
    expect(aws[0]!.files).toHaveLength(2);
    expect(aws[0]!.tools).toEqual(['claude']);
    expect(aws[0]!.preview.endsWith('MPLE')).toBe(true);
    expect(aws[0]!.live).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain(KEY);
  });

  test('a key across the boundary of two reads is found', () => {
    const pad = 'x'.repeat(61);
    const p = put('cut.jsonl', `${pad} ${KEY} tail\n`);
    expect(scanFileForKeys(p, 64).map((f) => f.rule)).toContain('aws-access-token');
  });

  test('the files of each home: Claude JSONL, Codex rollouts, and the database of OpenCode with its WAL', () => {
    const claude = put('c/projects/-p/aaaaaaaa-1111-2222-3333-444444444444.jsonl', '{}\n');
    const codex = put('x/sessions/2026/12/12/rollout-2026-12-12T10-00-00-aaaaaaaa-1111-2222-3333-444444444444.jsonl', '{}\n');
    put('x/sessions/2026/12/12/notes.jsonl', '{}\n');
    const db = put('o/opencode.db', 'SQLite');
    const wal = put('o/opencode.db-wal', 'wal');
    expect(transcriptFilesInHome(join(root, 'c'), 'claude')).toEqual([claude]);
    expect(transcriptFilesInHome(join(root, 'x'), 'codex')).toEqual([codex]);
    expect(transcriptFilesInHome(join(root, 'o'), 'opencode')).toEqual([db, wal]);
  });

  test('a key in the bytes of a SQLite page is found', () => {
    const p = put('o/opencode.db', Buffer.concat([Buffer.from([0, 1, 2, 255]), Buffer.from(`{"text":"key ${KEY}"}`), Buffer.from([0, 0])]) as unknown as string);
    expect(scanFileForKeys(p).map((f) => f.rule)).toContain('aws-access-token');
  });

  test('an unconfirmed value is counted, listed only with all, and a placeholder is no key', async () => {
    const bare = 'Q7xr2LmN9pVt4KsW8bYc3HdF6gJz1RqT5uAe0iOn';
    put('.claude/projects/-proj/aaaaaaaa-1111-2222-3333-444444444444.jsonl', line(`value ${bare} and API_KEY=your-api-key-here`));

    const r = await scanLocalTranscripts({ discover: discover() });
    expect(r.keys).toHaveLength(0);
    expect(r.unconfirmed).toBe(1);

    const all = await scanLocalTranscripts({ discover: discover(), all: true });
    expect(all.keys.map((k) => [k.rule, k.severity, k.unconfirmed])).toEqual([['aws-secret-key', 'medium', true]]);
  });

  test('a value confirmed in one transcript is confirmed in all', async () => {
    const bare = 'Q7xr2LmN9pVt4KsW8bYc3HdF6gJz1RqT5uAe0iOn';
    put('.claude/projects/-proj/aaaaaaaa-1111-2222-3333-444444444444.jsonl', line(`value ${bare}`));
    put('.claude/projects/-proj/bbbbbbbb-1111-2222-3333-444444444444.jsonl', line(`id AKIAQ7XR2LMN9PVT4KSW secret ${bare}`));
    const r = await scanLocalTranscripts({ discover: discover() });
    const aws = r.keys.filter((k) => k.rule === 'aws-secret-key');
    expect(aws).toHaveLength(1);
    expect(aws[0]!.files).toHaveLength(2);
    expect(aws[0]!.unconfirmed).toBeUndefined();
    // The secret-context row of the same value adds no row and no count.
    expect(r.keys.filter((k) => k.rule === 'secret-context')).toHaveLength(0);
    expect(r.unconfirmed).toBe(0);
  });

  test('--verify-live without trufflehog stops with the command that installs it', async () => {
    put('.claude/projects/-proj/aaaaaaaa-1111-2222-3333-444444444444.jsonl', line(KEY));
    const saved = process.env.CHAT_RECALL_DETECTOR_DIR;
    process.env.CHAT_RECALL_DETECTOR_DIR = join(root, 'no-detectors');
    try {
      await expect(scanLocalTranscripts({ discover: discover(), verifyLive: true })).rejects.toThrow(/chat-recall detectors install trufflehog/);
    } finally {
      if (saved === undefined) delete process.env.CHAT_RECALL_DETECTOR_DIR;
      else process.env.CHAT_RECALL_DETECTOR_DIR = saved;
    }
  });
});
