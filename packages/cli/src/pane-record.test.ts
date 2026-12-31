/** Which sessions get a pane record, and what a sweep makes of each record. */
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GONE_GRACE_MS, OPEN_GRACE_MS, RECORD_TTL_MS, agentWithId, bootId, claudeConversation, describePane, keptFlags, multiplexerOf, panesDir,
  readRecords, recordKey,
  sweepRecords, tokenOf, writeRecord, type PaneRecord, type ProcInfo, type ProcReader,
} from './pane-record.js';

const SID = '11111111-0000-4000-8000-000000000001';
const CWD = '/home/user/code/example';

let root: string;
const saved = process.env.CHAT_RECALL_DATA_DIR;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cr-panes-')); process.env.CHAT_RECALL_DATA_DIR = join(root, 'data'); });
afterEach(() => {
  if (saved === undefined) delete process.env.CHAT_RECALL_DATA_DIR; else process.env.CHAT_RECALL_DATA_DIR = saved;
  rmSync(root, { recursive: true, force: true });
});

const proc = (pid: number, ppid: number, args: string[], over: Partial<ProcInfo> = {}): ProcInfo => ({
  pid, ppid, args, comm: args[0].split('/').pop()!, pgrp: pid, tpgid: pid, tty: '34816', started: `${pid}00`, ...over,
});
const table = (...ps: ProcInfo[]): ProcReader => (pid) => ps.find((p) => p.pid === pid) ?? null;

const zellij = proc(10, 1, ['/usr/bin/zellij', '--server', '/run/user/1000/zellij/work'], { tty: '' });
const shell = proc(20, 10, ['zsh']);
const claude = proc(30, 20, ['claude', '--model', 'opus', 'fix the login']);
const hook = proc(40, 30, ['node', 'message-hook.js'], { tty: '', tpgid: -1 });
const zellijEnv = { ZELLIJ_SESSION_NAME: 'work', ZELLIJ_PANE_ID: '5', CLAUDE_CONFIG_DIR: '/home/user/.claude-b', API_KEY: 'x' };
const input = { tool: 'claude' as const, sessionId: SID, cwd: CWD, pid: 40 };

describe('the record of a pane', () => {
  test('a Claude session in Zellij: the pane, the profile and the flags, and no prompt', () => {
    expect(describePane(input, zellijEnv, table(zellij, shell, claude, hook), 1)).toEqual({
      v: 1, tool: 'claude', sessionId: SID, cwd: CWD, env: { CLAUDE_CONFIG_DIR: '/home/user/.claude-b' },
      flags: ['--model', 'opus'], agent: tokenOf(claude), updatedAt: 1,
      host: { kind: 'zellij', token: tokenOf(zellij), session: 'work', pane: '5' },
    });
  });

  test('a session in tmux', () => {
    const server = proc(11, 1, ['tmux', 'new'], { comm: 'tmux: server', tty: '' });
    const agent = proc(30, 11, ['node', '/usr/lib/codex.js']);
    const r = describePane({ ...input, tool: 'codex' }, { TMUX: '/tmp/tmux-1000/default,11,0', TMUX_PANE: '%3' }, table(server, agent, hook));
    expect(r?.host).toEqual({ kind: 'tmux', token: tokenOf(server), pane: '%3', socket: '/tmp/tmux-1000/default' });
  });

  test('a plain terminal lives until the next boot', () => {
    const r = describePane(input, {}, table(proc(20, 1, ['zsh']), claude, hook));
    expect(r?.host).toEqual({ kind: 'terminal', token: `boot:${bootId()}` });
  });

  test.each([
    ['a headless run', [zellij, shell, proc(30, 20, ['claude', '-p', 'x']), hook]],
    ['an agent with no terminal', [zellij, shell, proc(30, 20, ['claude'], { tty: '' }), hook]],
    ['an agent behind another one', [zellij, shell, proc(30, 20, ['claude'], { tpgid: 20 }), hook]],
    ['a background session', [zellij, proc(20, 10, ['claude', '--bg-pty-host']), claude, hook]],
    ['no agent above the hook', [zellij, shell, proc(40, 20, ['node', 'message-hook.js'])]],
  ])('%s has no record', (_name, ps) => {
    expect(describePane(input, zellijEnv, table(...ps))).toBeNull();
  });

  test('flags: a value stays with its flag, and the rest is dropped', () => {
    expect(keptFlags('claude', ['claude', '--resume', SID, '--effort=high', '--settings', '{"k":"v"}', '--dangerously-skip-permissions', '--', '--model', 'x']))
      .toEqual(['--effort=high', '--dangerously-skip-permissions']);
    expect(keptFlags('codex', ['codex', 'resume', 'a', '-p', 'work'])).toEqual(['-p', 'work']);
  });

  test('a pane that shows a background session gives the conversation of that session', () => {
    const dir = join(root, 'profile');
    mkdirSync(join(dir, 'sessions'), { recursive: true });
    mkdirSync(join(dir, 'jobs', 'j2'), { recursive: true });
    const put = (f: string, v: unknown) => writeFileSync(join(dir, f), JSON.stringify(v));
    put('sessions/1.json', { sessionId: 'own', parkedJobId: 'j1' });
    put('sessions/2.json', { sessionId: 'shown', jobId: 'j1' });
    put('sessions/3.json', { sessionId: 'own', parkedJobId: 'j2' });
    put('jobs/j2/state.json', { resumeSessionId: 'earlier' });
    put('sessions/4.json', { sessionId: 'own' });
    expect([1, 3, 4, 5].map((pid) => claudeConversation(dir, pid))).toEqual(['shown', 'earlier', 'own', null]);
  });
});

describe('the sweep', () => {
  const rec = (over: Partial<PaneRecord> = {}): PaneRecord => ({
    v: 1, tool: 'codex', sessionId: 'codex_a', cwd: CWD, env: {}, flags: [], agent: tokenOf(claude), updatedAt: 1,
    host: { kind: 'zellij', token: tokenOf(zellij), session: 'work', pane: '5' }, ...over,
  });
  const sweep = (now: number, ...ps: ProcInfo[]) => sweepRecords({ read: table(...ps), now, stopping: () => false, home: root });

  test('only the user reads the files', () => {
    writeRecord(rec());
    expect(statSync(panesDir()).mode & 0o777).toBe(0o700);
    expect(statSync(join(panesDir(), `${recordKey(rec())}.json`)).mode & 0o777).toBe(0o600);
  });

  test('the agent and the server are gone: the session is stopped, and stays so', () => {
    writeRecord(rec());
    expect(sweep(100).stopped.map((r) => r.sessionId)).toEqual(['codex_a']);
    expect(sweep(200).stopped[0].stoppedAt).toBe(100);
    expect(sweep(101 + RECORD_TTL_MS).stopped).toEqual([]);
    expect(readRecords()).toEqual([]);
  });

  test('the user closed the agent: the record goes after the grace time', () => {
    writeRecord(rec());
    expect(sweep(100, zellij).closed).toEqual([]);
    expect(sweep(99 + GONE_GRACE_MS, zellij).closed).toEqual([]);
    expect(sweep(100 + GONE_GRACE_MS, zellij).closed).toHaveLength(1);
    expect(readRecords()).toEqual([]);
  });

  test('a shutdown that ends the agent first leaves the record', () => {
    writeRecord(rec());
    sweepRecords({ read: table(zellij), now: 100, stopping: () => true });
    sweepRecords({ read: table(zellij), now: 200 + GONE_GRACE_MS, stopping: () => true });
    expect(sweep(300 + GONE_GRACE_MS).stopped).toHaveLength(1);
  });

  test('a pid that another process has now is not the agent', () => {
    writeRecord(rec());
    expect(sweep(100, { ...zellij, started: '9' }, { ...claude, started: '9' }).stopped).toHaveLength(1);
  });

  test('a session that runs again, and an older record of it, need no revive', () => {
    const old = { kind: 'zellij' as const, token: `1:1:${bootId()}`, session: 'work', pane: '1' };
    writeRecord(rec({ agent: `2:2:${bootId()}`, host: old }));
    writeRecord(rec({ updatedAt: 2 }));
    const s = sweep(100, zellij, claude);
    expect([s.running.length, s.stopped.length]).toEqual([1, 0]);
    expect(readRecords()).toHaveLength(1);
  });

  test('a session that revive opened is offered again only when its agent does not start', () => {
    writeRecord(rec({ stoppedAt: 50, opened: { at: 100, kind: 'zellij', session: 'work' } }));
    const soon = sweep(99 + OPEN_GRACE_MS);
    expect([soon.stopped.length, soon.opening.length]).toEqual([0, 1]);
    const late = sweep(100 + OPEN_GRACE_MS);
    expect([late.stopped.length, late.opening.length]).toEqual([1, 0]);
  });
});

describe('an agent that runs again with no hook', () => {
  const agy = proc(30, 20, ['agy', '--conversation', 'a1']);

  test('its command line has the id, and the shell that started it is not the agent', () => {
    const line = proc(20, 10, ['zsh', '-i', '-c', 'agy --conversation a1; exec zsh']);
    expect(agentWithId('agy', 'a1', [zellij, line, agy])).toBe(agy);
  });

  test.each([
    ['another conversation', proc(30, 20, ['agy', '--conversation', 'a2'])],
    ['another tool', proc(30, 20, ['codex', 'resume', 'a1'])],
    ['a headless run', proc(30, 20, ['agy', '--conversation', 'a1', '-p', 'x'])],
    ['an agent behind another one', { ...agy, tpgid: 20 }],
  ])('%s is not the session', (_name, p) => {
    expect(agentWithId('agy', 'a1', [p])).toBeUndefined();
  });

  test('the server above it is its multiplexer', () => {
    expect(multiplexerOf([agy, shell, zellij])).toEqual({ kind: 'zellij', token: tokenOf(zellij) });
    expect(multiplexerOf([agy, shell])).toBeNull();
  });
});
