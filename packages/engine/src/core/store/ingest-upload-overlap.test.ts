/**
 * The uploads of an ingest run beside its statements (issue #62).
 *
 * The client is a stub that records each statement, so the test needs no Postgres.
 */
import { afterEach, describe, expect, test } from 'vitest';
import { PgStore } from './pg.js';
import { gunzipText, resetObjectStore, setObjectStoreForTests } from './object-store.js';

// A body above 4 MB, which goes to object storage before the commit.
const BODY = JSON.stringify({ v: 6, messages: [{ line: 1, role: 'user', content: 'hello '.repeat(800_000) }] });
const BATCH = {
  chunks: [{
    chunkId: 's1:sync:0', itemId: 's1', sourceType: 'session' as const, title: 't', text: 'hello', chunkType: 'user',
    projectPath: '/home/user/code/example', projectId: 'example-app', filePath: '', mtime: 1,
  }],
  cachedContent: [{ id: 's1', sourceType: 'session', mtime: 1, content: BODY, messageCount: 1 }],
};

/** A store on an open transaction whose client records the statements. */
function storeWith(statements: string[], onStatement: (sql: string) => void = () => {}): PgStore {
  const store = new PgStore('postgres://unused', 'acme');
  (store as any).pinned = {
    query: async (sql: string) => { statements.push(sql); onStatement(sql); return { rows: [], rowCount: 0 }; },
  };
  return store;
}
const inserts = (statements: string[], table: string) => statements.findIndex((s) => new RegExp(`INSERT INTO ${table}\\b`).test(s));

describe('the uploads of an ingest batch', () => {
  afterEach(() => resetObjectStore());

  test('the chunks are written while a body is on its way, and the row that names it after it arrived', async () => {
    const statements: string[] = [];
    let chunksWritten!: () => void;
    const chunks = new Promise<void>((r) => { chunksWritten = r; });
    let atArrival = -1;
    let stored = '';
    // The upload ends only after the chunk insert: a batch that waits for it first never ends.
    setObjectStoreForTests({
      bucket: 'memory', delete: async () => {}, get: async () => Buffer.alloc(0),
      put: async (_key, body) => { await chunks; stored = gunzipText(body); atArrival = statements.length; },
    });
    const store = storeWith(statements, (sql) => { if (/INSERT INTO memory_chunks\b/.test(sql)) chunksWritten(); });
    await store.writeIngestBatch(BATCH as any);
    expect(stored).toBe(BODY);
    expect(inserts(statements, 'memory_chunks')).toBeGreaterThanOrEqual(0);
    expect(inserts(statements, 'content_cache')).toBeGreaterThanOrEqual(atArrival);
  });

  test('a statement that fails ends the batch with its own error, also when the upload fails too', async () => {
    const statements: string[] = [];
    setObjectStoreForTests({
      bucket: 'memory', delete: async () => {}, get: async () => Buffer.alloc(0),
      put: async () => { throw new Error('bucket unavailable'); },
    });
    const store = storeWith(statements, (sql) => { if (/INSERT INTO memory_chunks\b/.test(sql)) throw new Error('chunk insert failed'); });
    await expect(store.writeIngestBatch(BATCH as any)).rejects.toThrow('chunk insert failed');
    expect(inserts(statements, 'content_cache')).toBe(-1);
  });
});
