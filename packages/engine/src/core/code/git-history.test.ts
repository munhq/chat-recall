import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readGitHistory } from './collector.js';

describe('readGitHistory', () => {
  let repo: string;
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
  const commit = (file: string, text: string, message: string) => {
    writeFileSync(join(repo, file), text);
    git('add', '-A');
    git('commit', '-q', '-m', message);
  };

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'git-history-'));
    git('init', '-q', '-b', 'main');
    commit('a.ts', 'one\n', 'first');
    commit('é b.ts', 'one\n', 'second\n\nbody line\n\nCo-Authored-By: Claude <noreply@anthropic.com>');
    git('commit', '-q', '--allow-empty', '-m', 'no file');
    git('checkout', '-q', '-b', 'side');
    commit('a.ts', 'side\n', 'on the side');
    git('checkout', '-q', 'main');
    commit('a.ts', 'main\n', 'on main');
    try { git('merge', '-q', 'side'); } catch { /* the conflict that the merge commit resolves */ }
    commit('a.ts', 'both\n', 'merge the side\n\nGenerated with Claude');
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it('counts each commit, and a merge adds no churn', async () => {
    const h = await readGitHistory(repo);
    expect(h.totalCommits).toBe(6);
    expect(Object.fromEntries(h.churn)).toEqual({ 'a.ts': 3, 'é b.ts': 1 });
  });

  it('gives the files of the commits with an AI marker, also of a merge', async () => {
    const h = await readGitHistory(repo);
    expect(h.aiCommits).toBe(2);
    expect([...h.aiFiles].sort()).toEqual(['a.ts', 'é b.ts']);
  });

  it('gives empty counts for a folder with no history', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'git-history-none-'));
    try { expect(await readGitHistory(plain)).toEqual({ churn: new Map(), aiFiles: new Set(), aiCommits: 0, totalCommits: 0 }); }
    finally { rmSync(plain, { recursive: true, force: true }); }
  });
});
