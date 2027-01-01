/** Counts tokens from transcripts that this test writes in a temporary folder. */
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { collectUsage } from './collect.js';
import { recordsOfAppendOnlyFiles } from './jsonl.js';
import { agyRecord, piRecord, USAGE_READERS } from './readers.js';
import { accountName, HOUR_MS, UsageRollup } from './rollup.js';
import type { UsageBucket, UsageReader } from './types.js';

const NOW = Date.parse('2026-12-30T12:30:00Z');
const ENV = ['HOME', 'CHAT_RECALL_DATA_DIR', 'CHAT_RECALL_CLAUDE_HOME', 'CLAUDE_DIRS', 'CHAT_RECALL_CODEX_HOME', 'CHAT_RECALL_OPENCODE_DB'] as const;
const saved: Record<string, string | undefined> = {};
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'usage-'));
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.HOME = root;
  process.env.CHAT_RECALL_DATA_DIR = join(root, 'data');
});
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(root, { recursive: true, force: true });
});

const put = (path: string, lines: object[]): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return path;
};
const reply = (id: string, at: string, output: number, model = 'claude-opus-5-6') => ({
  type: 'assistant', uuid: `${id}-${output}`, timestamp: at,
  message: { id, model, usage: { input_tokens: 10, output_tokens: output, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 } },
});
const owner = (accountUuid: string) => ({ type: 'session-owner', accountUuid, organizationUuid: 'org', sessionId: 's' });
const reader = (tool: string): UsageReader => USAGE_READERS.find((r) => r.tool === tool)!;
const claudeOnly = { now: NOW, readers: [reader('claude')] };
const sum = (b: UsageBucket[], k: 'replies' | 'output' | 'input' | 'cacheRead') => b.reduce((n, x) => n + x[k], 0);

/** Two homes, with CLAUDE_DIRS so that the test does not depend on the home of the machine. */
function twoHomes(): { main: string; work: string } {
  const main = join(root, '.claude');
  const work = join(root, '.claude-work');
  mkdirSync(join(main, 'projects'), { recursive: true });
  mkdirSync(join(work, 'projects'), { recursive: true });
  process.env.CHAT_RECALL_CLAUDE_HOME = main;
  process.env.CLAUDE_DIRS = work;
  return { main, work };
}

describe('the rollup', () => {
  test('a reply with many lines counts one time, with its highest output', () => {
    const r = new UsageRollup();
    const rec = (output: number) => ({ key: 'm1', ts: NOW, provider: 'p', model: 'm', input: 10, output, cacheRead: 100, cacheWrite: 0, reasoning: 0 });
    for (const out of [5, 40, 40, 7]) r.add('claude', { id: 'a', name: 'a' }, rec(out));
    expect(r.result()).toHaveLength(1);
    expect(r.result()[0]).toMatchObject({ replies: 1, input: 10, output: 40, cacheRead: 100 });
  });

  test('the account has the name of the home folder of the tool', () => {
    expect(accountName('claude', '/home/user/.claude-work/projects')).toBe('claude-work');
    expect(accountName('codex', '/home/user/.codex/sessions')).toBe('codex');
    expect(accountName('agy', '/home/user/.gemini/antigravity-cli/brain')).toBe('agy');
    expect(accountName('opencode', '/home/user/.local/share/opencode/opencode.db')).toBe('opencode');
    expect(accountName('pi', '/home/user/.pi/agent/sessions')).toBe('pi');
    expect(accountName('hermes', '/home/user/.hermes/profiles/lab/state.db')).toBe('hermes-lab');
  });
});

describe('claude', () => {
  test('a copied reply counts one time, in the hour of the reply', async () => {
    process.env.CHAT_RECALL_CLAUDE_HOME = join(root, '.claude');
    const dir = join(root, '.claude', 'projects', 'p');
    put(join(dir, 'one.jsonl'), [reply('m1', '2026-12-30T08:10:00Z', 20), reply('m1', '2026-12-30T08:10:01Z', 20)]);
    put(join(dir, 'two.jsonl'), [reply('m1', '2026-12-30T08:10:00Z', 20), reply('m2', '2026-12-30T09:00:00Z', 7)]);
    const { buckets } = await collectUsage(null, claudeOnly);
    expect(buckets.map((b) => [new Date(b.hour).toISOString(), b.replies, b.output])).toEqual([
      ['2026-12-30T08:00:00.000Z', 1, 20], ['2026-12-30T09:00:00.000Z', 1, 7],
    ]);
    expect(buckets[0].account).toBe('claude');
  });

  test('the next read covers the open hours with their full values, and continues in the file', async () => {
    process.env.CHAT_RECALL_CLAUDE_HOME = join(root, '.claude');
    const file = put(join(root, '.claude', 'projects', 'p', 'one.jsonl'), [reply('m1', '2026-12-30T05:00:00Z', 1), reply('m2', '2026-12-30T12:05:00Z', 2)]);
    const first = await collectUsage(null, claudeOnly);
    expect(sum(first.buckets, 'replies')).toBe(2);
    expect(first.state.tools.claude!.files[file].offset).toBeGreaterThan(0);
    appendFileSync(file, JSON.stringify(reply('m3', '2026-12-30T12:20:00Z', 4)) + '\n');
    const second = await collectUsage(first.state, claudeOnly);
    expect(second.buckets).toHaveLength(1);
    expect(second.buckets[0]).toMatchObject({ hour: Date.parse('2026-12-30T12:00:00Z'), replies: 2, output: 6 });
  });

  test('the owner line decides the account of a transcript that was copied to the main home', async () => {
    const { main, work } = twoHomes();
    writeFileSync(join(work, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'uuid-work' } }));
    const claude = reader('claude');
    const homes = [join(work, 'projects'), join(main, 'projects')];
    put(join(main, 'projects', 'p', 's1.jsonl'), [owner('uuid-work'), reply('m1', '2026-12-30T08:00:00Z', 3)]);
    put(join(main, 'projects', 'p', 's1', 'subagents', 'a.jsonl'), [reply('m2', '2026-12-30T08:01:00Z', 4)]);
    put(join(main, 'projects', 'p', 'old.jsonl'), [reply('m3', '2026-12-30T08:02:00Z', 5)]);
    const got: Record<string, string | undefined> = {};
    const from: Record<string, string> = {};
    for (const h of homes) {
      for await (const r of claude.read(h, { sinceMs: 0, nextSinceMs: NOW, cursors: {}, nextCursors: {} })) {
        got[r.key] = r.account?.name;
        from[r.key] = `${r.session} ${r.origin}`;
      }
    }
    // Both the session and its subagent belong to the account in the owner line.
    expect(got.m1).toBe(got.m2);
    expect(got.m1).toMatch(/^claude-/);
    expect(from).toEqual({ m1: 's1 ', m2: 's1 subagent', m3: 'old ' });
  });
});

test('claude: the entry point says if a person or a script started the session', async () => {
  process.env.CHAT_RECALL_CLAUDE_HOME = join(root, '.claude');
  const at = '2026-12-30T08:00:00Z';
  put(join(root, '.claude', 'projects', 'p', 's1.jsonl'), [{ ...reply('m1', at, 1), entrypoint: 'cli' }]);
  put(join(root, '.claude', 'projects', 'p', 's2.jsonl'), [{ ...reply('m2', at, 1), entrypoint: 'sdk-cli' }]);
  const { buckets } = await collectUsage(null, claudeOnly);
  expect(buckets.map((b) => `${b.session} ${b.origin}`).sort()).toEqual(['s1 person', 's2 script']);
});

test('a skipped project sends no total, and its subagents send none', async () => {
  process.env.CHAT_RECALL_CLAUDE_HOME = join(root, '.claude');
  process.env.CHAT_RECALL_CODEX_HOME = join(root, '.codex');
  const at = '2026-12-30T08:00:00Z';
  const projects = join(root, '.claude', 'projects');
  put(join(projects, '-home-user-acme', 's1.jsonl'), [reply('m1', at, 1)]);
  put(join(projects, '-home-user-acme', 's1', 'subagents', 'a.jsonl'), [reply('m2', at, 1)]);
  put(join(projects, '-home-user-example', 's2.jsonl'), [reply('m3', at, 1)]);
  const count = (n: number) => ({ type: 'event_msg', timestamp: at, payload: { type: 'token_count', info: { total_token_usage: { input_tokens: n }, last_token_usage: { input_tokens: n } } } });
  for (const [name, n] of [['acme', 8], ['example', 9]] as const) {
    put(join(root, '.codex', 'sessions', `rollout-${name}.jsonl`), [{ type: 'session_meta', payload: { id: name, cwd: `/home/user/${name}` } }, count(n)]);
  }
  const all = { now: NOW, readers: [reader('claude'), reader('codex')] };
  expect((await collectUsage(null, all)).buckets).toHaveLength(5);
  const { buckets } = await collectUsage(null, { ...all, skipProject: (p) => p === '/home/user/acme' });
  expect(buckets.map((b) => b.session).sort()).toEqual(['codex_example', 's2']);
  expect(JSON.stringify(buckets)).not.toContain('/home/user');
});

describe('the other tools', () => {
  test('codex: a repeated total counts one time, and cached input is apart', async () => {
    process.env.CHAT_RECALL_CODEX_HOME = join(root, '.codex');
    const tokens = (at: string, total: number, last: number) => ({
      type: 'event_msg', timestamp: at,
      payload: { type: 'token_count', info: {
        total_token_usage: { input_tokens: total, cached_input_tokens: 0, output_tokens: total },
        last_token_usage: { input_tokens: last, cached_input_tokens: 4, output_tokens: 3, reasoning_output_tokens: 1 } } },
    });
    put(join(root, '.codex', 'sessions', '2026', '12', '30', 'rollout-1.jsonl'), [
      { type: 'turn_context', timestamp: '2026-12-30T08:00:00Z', payload: { model: 'gpt-5' } },
      tokens('2026-12-30T08:00:01Z', 10, 10), tokens('2026-12-30T08:00:02Z', 10, 10), tokens('2026-12-30T08:00:03Z', 30, 20),
    ]);
    const { buckets } = await collectUsage(null, { now: NOW, readers: [reader('codex')] });
    expect(buckets).toHaveLength(1);
    expect(buckets[0]).toMatchObject({ model: 'gpt-5', replies: 2, input: 22, cacheRead: 8, output: 6, reasoning: 2 });
  });

  test('opencode: provider and model come from the message', async () => {
    const path = join(root, 'opencode', 'opencode.db');
    mkdirSync(dirname(path), { recursive: true });
    process.env.CHAT_RECALL_OPENCODE_DB = path;
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
    const add = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)');
    add.run('a', 's', NOW, NOW, JSON.stringify({ role: 'assistant', providerID: 'acme', modelID: 'm-1', tokens: { input: 5, output: 6, reasoning: 2, cache: { read: 7, write: 1 } } }));
    add.run('u', 's', NOW, NOW, JSON.stringify({ role: 'user' }));
    db.close();
    const { buckets } = await collectUsage(null, { now: NOW, readers: [reader('opencode')] });
    expect(buckets).toHaveLength(1);
    expect(buckets[0]).toMatchObject({ account: 'opencode', provider: 'acme', model: 'm-1', input: 5, output: 8, cacheRead: 7, cacheWrite: 1, reasoning: 2 });
  });

  test('opencode: the folder names the project of a session outside a git repository', async () => {
    const path = join(root, 'opencode', 'opencode.db');
    mkdirSync(dirname(path), { recursive: true });
    process.env.CHAT_RECALL_OPENCODE_DB = path;
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE project (id TEXT, worktree TEXT);
      CREATE TABLE session (id TEXT, project_id TEXT, parent_id TEXT, directory TEXT);
      INSERT INTO project VALUES ('global', '/'), ('p', '/home/user/code/example');
      INSERT INTO session VALUES ('s1', 'global', NULL, '/home/user/acme'), ('s2', 'p', NULL, '/home/user/code/example/src')`);
    const add = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)');
    for (const s of ['s1', 's2']) add.run(s, s, NOW, NOW, JSON.stringify({ role: 'assistant', tokens: { input: 5 } }));
    db.close();
    const asked: string[] = [];
    const { buckets } = await collectUsage(null, { now: NOW, readers: [reader('opencode')], skipProject: (p) => { asked.push(p); return p === '/home/user/acme'; } });
    expect(asked.sort()).toEqual(['/home/user/acme', '/home/user/code/example']);
    expect(buckets.map((b) => b.session)).toEqual(['opencode_s2']);
  });

  test('antigravity: the time of a reply is the time of its first step', () => {
    const v = (id: number, n: number) => Buffer.from([id << 3, n]);
    const b = (tag: number[], body: Buffer) => Buffer.concat([Buffer.from([...tag, body.length]), body]);
    const usage = Buffer.concat([v(2, 11), v(3, 22), v(5, 33), v(9, 4)]);
    // Field 1 holds the usage (4) and the model (19). Field 2 holds the steps 7 and 8.
    const inner = Buffer.concat([b([0x22], usage), b([0x9a, 0x01], Buffer.from('gemini-x'))]);
    const data = Buffer.concat([b([0x0a], inner), b([0x12], Buffer.from([7, 8]))]);
    expect(agyRecord('c.db', 0, data, (s) => (s === 7 ? NOW : 0))).toEqual({
      key: 'c.db:0', ts: NOW, provider: 'google', model: 'gemini-x', input: 11, output: 22, cacheRead: 33, cacheWrite: 0, reasoning: 4,
    });
    expect(agyRecord('c.db', 0, Buffer.from([0xff]), () => NOW)).toBeNull();
  });

  test('pi: a half line gives no record', () => {
    expect(piRecord('{"message":{"usage":{"input":1')).toBeNull();
    expect(piRecord(JSON.stringify({ id: 'x', message: { timestamp: NOW, provider: 'p', model: 'm', usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } } })))
      .toMatchObject({ ts: NOW, input: 1, output: 2, cacheRead: 3, cacheWrite: 4 });
  });
});

test('a tool that cannot be read keeps its state and does not stop the others', async () => {
  const broken: UsageReader = { tool: 'pi', sources: () => ['/none'], async *read() { throw new Error('unreadable'); } };
  const fine: UsageReader = {
    tool: 'codex', sources: () => [root],
    read: (source, opts) => recordsOfAppendOnlyFiles(source, 'usage', piRecord, opts),
  };
  const before = { version: 1, tools: { pi: { openFrom: NOW - 9 * HOUR_MS, sources: ['src_x'], files: {} } } };
  const r = await collectUsage(before, { now: NOW, readers: [broken, fine] });
  expect(r.failed).toEqual([{ tool: 'pi', error: 'unreadable' }]);
  expect(r.state.tools.pi).toEqual(before.tools.pi);
  expect(r.state.tools.codex).toBeDefined();
});
