/**
 * The secret count of `init`: newest sessions first, a time budget, and a line
 * that never claims more than what was read.
 */
import { describe, test, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { previewSecrets, secretPreviewLine } from './secret-preview.js';

function sessions(texts: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'cr-secret-preview-'));
  return texts.map((t, i) => {
    const fullPath = join(dir, `s${i}.jsonl`);
    writeFileSync(fullPath, t);
    return { fullPath, mtime: 1000 + i };
  });
}

describe('previewSecrets', () => {
  test('counts sessions with a key and the keys in all, with the sync redactor', async () => {
    const list = sessions([
      '{"text":"export GITHUB_TOKEN=ghp_' + 'a'.repeat(36) + '"}\n',
      '{"text":"no secret here"}\n',
      '{"text":"AKIA' + 'B'.repeat(16) + ' and sk-ant-' + 'c'.repeat(48) + '"}\n',
    ]);
    const p = await previewSecrets(list);
    expect(p).toMatchObject({ checked: 3, withSecrets: 2, complete: true });
    expect(p.found).toBeGreaterThanOrEqual(3);
  });

  test('reads the newest first and stops at the budget', async () => {
    const list = sessions(['old', 'mid', 'new']);
    const read: string[] = [];
    let t = 0;
    const p = await previewSecrets(list, {
      budgetMs: 2,
      now: () => t,
      count: (text) => { read.push(text); t += 1; return text === 'new' ? 1 : 0; },
    });
    expect(read).toEqual(['new', 'mid']);
    expect(p).toEqual({ checked: 2, withSecrets: 1, found: 1, complete: false });
  });

  test('reads only one-file-per-session transcripts, once each', async () => {
    const [a] = sessions(['x']);
    const p = await previewSecrets([a!, a!, { fullPath: '/home/user/.local/share/example/store.db', mtime: 1 }], { count: () => 0 });
    expect(p.checked).toBe(1);
  });

  test('skips a file larger than the limit and says the read is partial', async () => {
    const list = sessions(['a'.repeat(100), 'b']);
    const p = await previewSecrets(list, { maxFileBytes: 50, count: () => 0 });
    expect(p).toMatchObject({ checked: 1, complete: false });
  });
});

describe('secretPreviewLine', () => {
  test('names the scope that was read', () => {
    expect(secretPreviewLine({ checked: 0, withSecrets: 0, found: 0, complete: true })).toBeNull();
    expect(secretPreviewLine({ checked: 12, withSecrets: 0, found: 0, complete: true })).toBe('No passwords or keys found in 12 sessions.');
    expect(secretPreviewLine({ checked: 40, withSecrets: 1, found: 1, complete: false }))
      .toBe('1 of your 40 newest sessions holds 1 password or key. They are removed before upload.');
    expect(secretPreviewLine({ checked: 9, withSecrets: 3, found: 7, complete: true }))
      .toBe('3 of 9 sessions hold 7 passwords or keys. They are removed before upload.');
  });
});
