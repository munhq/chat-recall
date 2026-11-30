/**
 * The temp archives of large sessions must never take the daemon down or fill
 * the disk of the machine.
 *
 * On 2026-11-30 the system temp folder of a developer machine (a 12 GB tmpfs, so
 * memory) was full of `cr-archive-*.json.gz` files of 0.5 to 1 GB. The archives
 * of one walk wait for their upload until the walk ends, a process that stopped
 * before the upload left its files for good, and every restart added more. Once
 * the folder was full, a write failed with ENOSPC, the error event of the write
 * stream had no listener, and the daemon ended with an uncaught exception on
 * each start: 59 restarts.
 */
import { describe, test, expect, afterEach, beforeEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ArchiveBudgetError, archiveBytesOnDisk, archiveTempDir, releaseArchive, sweepOrphanArchives, writeArchiveFile,
} from './raw-archive-parts.js';

const made: string[] = [];
const saved: Record<string, string | undefined> = {};
const ENV = ['CHAT_RECALL_DATA_DIR', 'CHAT_RECALL_ARCHIVE_DIR', 'CHAT_RECALL_ARCHIVE_MAX_MB'];

beforeEach(() => { for (const k of ENV) saved[k] = process.env[k]; delete process.env.CHAT_RECALL_ARCHIVE_DIR; delete process.env.CHAT_RECALL_ARCHIVE_MAX_MB; });
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]!; }
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'cr-archive-test-')); made.push(d); return d; };
const name = (n: string) => `cr-archive-${n.padStart(16, '0')}.json.gz`;
const memory = (text: string) => ({ kind: 'memory' as const, files: [{ name: 's.jsonl', text }] });
const small = memory(JSON.stringify({ type: 'user', message: { content: 'hello' } }) + '\n');

describe('a write error', () => {
  test('rejects the write and removes nothing else, with no uncaught exception', async () => {
    const events: unknown[] = [];
    const onErr = (e: unknown) => events.push(e);
    process.on('uncaughtException', onErr);
    process.on('unhandledRejection', onErr);
    try {
      // The folder is gone: the stream reports ENOENT as an event, the same way a full disk reports ENOSPC.
      await expect(writeArchiveFile(small, { tool: 'claude', mtime: 1 }, (t) => t, join(tmp(), 'missing', 'deeper'))).rejects.toThrow();
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
    } finally {
      process.off('uncaughtException', onErr);
      process.off('unhandledRejection', onErr);
    }
    expect(events).toEqual([]);
  });
});

describe('the budget of the archives that wait for an upload', () => {
  test('a write over the budget is refused before any byte is written', async () => {
    const dir = tmp();
    process.env.CHAT_RECALL_ARCHIVE_MAX_MB = '1';
    writeFileSync(join(dir, name('1')), Buffer.alloc(2 * 1024 * 1024));
    await expect(writeArchiveFile(small, { tool: 'claude', mtime: 1 }, (t) => t, dir)).rejects.toBeInstanceOf(ArchiveBudgetError);
    expect(readdirSync(dir)).toEqual([name('1')]);
  });

  test('the bytes on disk are read from the folder, so a worker and the main thread agree', () => {
    const dir = tmp();
    writeFileSync(join(dir, name('a')), Buffer.alloc(1000));
    writeFileSync(join(dir, name('b')), Buffer.alloc(500));
    writeFileSync(join(dir, 'notes.txt'), Buffer.alloc(9999));
    expect(archiveBytesOnDisk(dir)).toBe(1500);
  });

  test('a write inside the budget succeeds, and the release removes the file', async () => {
    const dir = tmp();
    const file = await writeArchiveFile(small, { tool: 'claude', mtime: 1 }, (t) => t, dir);
    expect(existsSync(file.path)).toBe(true);
    expect(archiveBytesOnDisk(dir)).toBe(file.gzSize);
    releaseArchive(file.path);
    expect(existsSync(file.path)).toBe(false);
  });
});

describe('the archives that a stopped process left', () => {
  test('the sweep removes the old ones and keeps the recent ones and every other file', () => {
    const dir = tmp();
    const now = Date.now();
    const old = join(dir, name('1'));
    const fresh = join(dir, name('2'));
    const other = join(dir, 'unrelated.json.gz');
    for (const f of [old, fresh, other]) writeFileSync(f, 'x');
    const threeHoursAgo = new Date(now - 3 * 3600 * 1000);
    utimesSync(old, threeHoursAgo, threeHoursAgo);
    utimesSync(other, threeHoursAgo, threeHoursAgo);

    expect(sweepOrphanArchives({ dirs: [dir], now })).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  test('the sweep reaches the system temp folder of an earlier version, in a second folder', () => {
    const a = tmp(); const b = tmp();
    const now = Date.now();
    for (const d of [a, b]) {
      const f = join(d, name('3'));
      writeFileSync(f, 'x');
      const old = new Date(now - 5 * 3600 * 1000);
      utimesSync(f, old, old);
    }
    expect(sweepOrphanArchives({ dirs: [a, b], now })).toBe(2);
  });
});

describe('the folder of the archives', () => {
  test('is a folder of the data directory, so a tmpfs does not hold it', () => {
    const data = tmp();
    process.env.CHAT_RECALL_DATA_DIR = data;
    expect(archiveTempDir()).toBe(join(data, 'archive-tmp'));
    expect(existsSync(join(data, 'archive-tmp'))).toBe(true);
  });

  test('CHAT_RECALL_ARCHIVE_DIR moves it', () => {
    const where = join(tmp(), 'elsewhere');
    process.env.CHAT_RECALL_ARCHIVE_DIR = where;
    expect(archiveTempDir()).toBe(where);
    mkdirSync(where, { recursive: true });
  });
});
