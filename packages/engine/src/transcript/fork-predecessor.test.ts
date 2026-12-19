import { describe, test, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectForkPredecessor } from './raw.js';

const dirs: string[] = [];
function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'cr-fork-test-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('detectForkPredecessor', () => {
  test('returns null for non-jsonl paths such as SQLite databases', () => {
    const dir = makeDir();
    const db = join(dir, 'opencode.db');
    writeFileSync(db, JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' }, parentUuid: 'p1' }) + '\n');
    expect(detectForkPredecessor(db)).toBeNull();
  });

  test('returns null for a jsonl file larger than the 16 MB guard', () => {
    const dir = makeDir();
    const big = join(dir, 'big.jsonl');
    writeFileSync(big, JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' }, parentUuid: 'p1' }) + '\n');
    truncateSync(big, 17 * 1024 * 1024);
    expect(detectForkPredecessor(big)).toBeNull();
  });

  test('finds the sibling predecessor for a forked Claude jsonl session', () => {
    const dir = makeDir();
    const parent = join(dir, 'parent-session.jsonl');
    const child = join(dir, 'child-session.jsonl');
    const hugeSibling = join(dir, 'huge-sibling.jsonl');
    writeFileSync(hugeSibling, '{"uuid":"p1"}\n');
    truncateSync(hugeSibling, 17 * 1024 * 1024);
    writeFileSync(parent, JSON.stringify({ type: 'user', uuid: 'p1', message: { role: 'user', content: 'hello' } }) + '\n');
    writeFileSync(child, JSON.stringify({ type: 'user', uuid: 'c1', parentUuid: 'p1', message: { role: 'user', content: 'fork' } }) + '\n');
    expect(detectForkPredecessor(child)).toBe('parent-session');
  });
});
