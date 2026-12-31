/** What `chat-recall revive` opens, and with which command. */
import { describe, expect, test } from 'vitest';
import { agentLine, attachLine, cleanEnv, paneCommand, planRevive, rawIdOf } from './revive.js';
import type { PaneRecord } from './pane-record.js';
import type { HostLayout } from './pane-layout.js';

const rec = (over: Partial<PaneRecord> = {}): PaneRecord => ({
  v: 1, tool: 'claude', sessionId: 'abc', cwd: '/home/user/code/example', env: {}, flags: [], agent: '3:3:b', updatedAt: 1,
  host: { kind: 'zellij', token: '1:1:b', session: 'work', pane: '5' }, ...over,
});
const layout: HostLayout = {
  v: 1, takenAt: 1, host: { kind: 'zellij', token: '1:1:b', session: 'work' },
  sessions: [{ name: 'work', tabs: [{ panes: [{ id: '5', x: 0, y: 0, w: 80, h: 24 }, { id: '6', x: 0, y: 24, w: 80, h: 24 }] }] }],
};
const plan = (rs: PaneRecord[], over: Parameters<typeof planRevive>[1] = {}) =>
  planRevive(rs, { layoutOf: () => layout, folderExists: () => true, ...over });

describe('the command', () => {
  test.each([
    ['claude', 'abc', 'claude --resume abc'],
    ['agy', 'agy_abc', 'agy --conversation abc'],
    ['opencode', 'opencode_ses_1', 'opencode -s ses_1'],
    ['codex', 'codex_abc', 'codex resume abc'],
    ['cursor', 'cursor_abc', 'cursor-agent --resume abc'],
    ['pi', 'pi_abc', 'pi --session abc'],
  ] as const)('%s opens its session by id', (tool, sessionId, line) => {
    expect(agentLine(rec({ tool, sessionId }))).toBe(line);
    expect(rawIdOf(rec({ tool, sessionId }))).toBe(line.split(' ').at(-1));
  });

  test('the profile goes before it and the flags after it, quoted', () => {
    expect(agentLine(rec({ env: { CLAUDE_CONFIG_DIR: "/home/user/my 'b'" }, flags: ['--model', 'a b'] })))
      .toBe(`CLAUDE_CONFIG_DIR='/home/user/my '\\''b'\\''' claude --resume abc --model 'a b'`);
  });

  test('an id that is not an id gives no command', () => {
    expect(agentLine(rec({ sessionId: 'a; touch /tmp/x' }))).toBeNull();
  });

  test('the pane keeps a shell when the agent ends, and an unknown shell is not used', () => {
    expect(paneCommand(rec(), '/usr/bin/zsh')).toEqual(['/usr/bin/zsh', '-i', '-c', 'claude --resume abc; exec /usr/bin/zsh']);
    expect(paneCommand(rec(), '/opt/bin/nu')?.[0]).toBe('/bin/sh');
  });
});

describe('the plan', () => {
  test('a session goes to its saved layout', () => {
    const p = plan([rec()]);
    expect(p.groups).toHaveLength(1);
    expect(p.groups[0].session).toBe(layout.sessions[0]);
  });

  test('a pane that the saved layout does not have gets a tab of its own', () => {
    const p = plan([rec(), rec({ sessionId: 'def', host: { ...rec().host, pane: '9' } })]);
    expect(p.groups).toHaveLength(1);
    expect(p.groups[0].session.tabs.map((t) => t.panes.map((x) => x.id))).toEqual([['5', '6'], ['9']]);
    expect(p.groups[0].records).toHaveLength(2);
  });

  test('sessions of a plain terminal open in a multiplexer only on request', () => {
    const r = rec({ host: { kind: 'terminal', token: 'boot:x' } });
    expect(plan([r])).toMatchObject({ groups: [], terminals: [r] });
    expect(plan([r], { into: 'tmux' })).toMatchObject({ groups: [{ kind: 'tmux', records: [r] }], terminals: [] });
  });

  test('a folder that is gone is a reason', () => {
    expect(plan([rec()], { folderExists: () => false }).failed[0].reason).toContain('/home/user/code/example does not exist');
  });
});

test('a new server gets neither the pane nor the session that revive runs in', () => {
  expect(cleanEnv({ PATH: '/bin', ZELLIJ: '0', ZELLIJ_SESSION_NAME: 'a', TMUX: 'b', CLAUDE_CODE_SESSION_ID: 'c', ZELLIJ_CONFIG_DIR: '/c' }))
    .toEqual({ PATH: '/bin', ZELLIJ_CONFIG_DIR: '/c' });
});

test('the line that attaches', () => {
  expect(attachLine({ kind: 'zellij', name: 'my work' })).toBe("zellij attach 'my work'");
  expect(attachLine({ kind: 'tmux', name: 'a', socket: '/tmp/tmux-1000/default' })).toBe('tmux attach -t a');
  expect(attachLine({ kind: 'tmux', name: 'a', socket: '/tmp/x' })).toBe('tmux -S /tmp/x attach -t a');
});
