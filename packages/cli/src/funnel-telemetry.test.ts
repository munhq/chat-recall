/**
 * The setup steps of `init`: counts only, an install id that is made once, and
 * nothing at all when the person turned telemetry off.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { countLocalSessions, installId, sendFunnelStep, funnelEnabled } from './funnel-telemetry.js';

let dir = '';
const saved = { ...process.env };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cr-funnel-'));
  process.env.CHAT_RECALL_DATA_DIR = dir;
  delete process.env.CHAT_RECALL_TELEMETRY;
  delete process.env.DO_NOT_TRACK;
});
afterEach(() => { process.env = { ...saved }; });

describe('install id', () => {
  test('is made once and kept in the data folder', () => {
    const a = installId();
    expect(a).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(installId()).toBe(a);
    expect(readFileSync(join(dir, 'install-id'), 'utf8').trim()).toBe(a);
  });

  test('is not made when telemetry is off', () => {
    process.env.CHAT_RECALL_TELEMETRY = '0';
    expect(funnelEnabled()).toBe(false);
    expect(installId()).toBeNull();
    process.env.CHAT_RECALL_TELEMETRY = '';
    process.env.DO_NOT_TRACK = '1';
    expect(installId(process.env)).toBeNull();
  });
});

describe('sendFunnelStep', () => {
  test('posts the step with counts to the server and never throws', async () => {
    const fetch = vi.fn().mockRejectedValue(new Error('offline'));
    expect(() => sendFunnelStep('https://example.com/', 'cli_sources_found', { sessions: 3, tools: { claude: 3 } }, { fetch })).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://example.com/api/telemetry/funnel');
    expect(JSON.parse(init.body)).toEqual({ install_id: installId(), step: 'cli_sources_found', fields: { sessions: 3, tools: { claude: 3 } } });
  });

  test('the promise ends when the send fails, so a command that exits next can wait for it', async () => {
    const fetch = vi.fn().mockRejectedValue(new Error('offline'));
    await expect(sendFunnelStep('https://example.com', 'cli_scan_finished', { keys: 2 }, { fetch })).resolves.toBeUndefined();
    expect(JSON.parse(fetch.mock.calls[0]![1].body).fields).toEqual({ keys: 2 });
  });

  test('sends nothing when telemetry is off', () => {
    process.env.DO_NOT_TRACK = '1';
    const fetch = vi.fn();
    sendFunnelStep('https://example.com', 'cli_init_started', {}, { fetch });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('countLocalSessions', () => {
  test('counts per tool and finds the oldest start', () => {
    const r = countLocalSessions([
      { id: 'claude', listSessions: () => [{ created: '2026-06-14T09:00:00Z', projectPath: '/home/user/code/example-app' }, { created: '2026-09-01T09:00:00Z', projectPath: '/home/user/code/example-app/' }] },
      { id: 'cursor', listSessions: () => [{ created: '2026-07-01T09:00:00Z', projectPath: '/home/user/code/other' }] },
      { id: 'codex', listSessions: () => [] },
      { id: 'broken', listSessions: () => { throw new Error('unreadable'); } },
    ]);
    expect(r).toEqual({ total: 3, byTool: { claude: 2, cursor: 1 }, oldest: '2026-06-14T09:00:00Z', topProject: 'example-app' });
  });
});
