/** The switch of the sends between sessions on this machine (munhq/desk#304). */
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { loadSettings, mergeSettings, sendsOffReason } from './settings.js';

let tmpRoot: string;
const ORIG_DATA_DIR = process.env.CHAT_RECALL_DATA_DIR;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'cr-settings-messages-'));
  process.env.CHAT_RECALL_DATA_DIR = tmpRoot;
});

afterEach(() => {
  if (ORIG_DATA_DIR === undefined) delete process.env.CHAT_RECALL_DATA_DIR;
  else process.env.CHAT_RECALL_DATA_DIR = ORIG_DATA_DIR;
  rmSync(tmpRoot, { recursive: true, force: true });
});

function writeSettings(body: object): void {
  mkdirSync(join(tmpRoot, 'settings'), { recursive: true });
  writeFileSync(join(tmpRoot, 'settings', 'settings.json'), JSON.stringify(body));
}

describe('sends between sessions', () => {
  test('are on with no setting', () => {
    expect(loadSettings().messages).toEqual({ sends: 'on' });
    expect(sendsOffReason({})).toBeNull();
  });

  test('a machine turns them off in settings, and the refusal names the other sender', () => {
    writeSettings({ v: 4, messages: { sends: 'off', sendWith: 'desk session message (MCP session_message)' } });
    const reason = sendsOffReason({});
    expect(reason).toContain('chat-recall sends are off on this machine');
    expect(reason).toContain('desk session message (MCP session_message)');
  });

  test('CHAT_RECALL_SENDS=off turns them off too, and a value that is not off keeps them on', () => {
    expect(sendsOffReason({ CHAT_RECALL_SENDS: 'off' })).toContain('chat-recall sends are off');
    writeSettings({ v: 4, messages: { sends: 'maybe' } });
    expect(loadSettings().messages.sends).toBe('on');
  });

  test('a partial update keeps the other fields', () => {
    const merged = mergeSettings(loadSettings(), { messages: { sends: 'off' } });
    expect(merged.messages).toEqual({ sends: 'off' });
  });
});
