/**
 * The raw archive round-trip once the bytes live in object storage.
 *
 * raw_sessions.gz was 1232 MB of a 3564 MB production database, all of it
 * TOAST, and only getRawSession ever read it. The bytes now go to an S3
 * bucket and the row keeps the key.
 *
 * The cases that matter are the mixed ones: a deployment with no bucket
 * configured must keep writing bytes to Postgres, and a row written before the
 * move must still read back. Both shapes exist in the same table at once
 * during the backfill.
 *
 * Gated on DATABASE_URL. The object-storage cases use the bucket of
 * RAW_ARCHIVE_S3_ENDPOINT, and an object store in memory when it is not set.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import pg from 'pg';
import { createStore } from './index.js';
import { resetObjectStore, objectStoreFromEnv, ObjectNotFound, ObjectStore, setObjectStoreForTests, type RawObjectStore } from './object-store.js';
import { pgAdminUrl } from '../../test-support/pg-urls.js';

const PG_URL = process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;
const HAS_OBJECTS = !!process.env.RAW_ARCHIVE_S3_ENDPOINT && !!process.env.RAW_ARCHIVE_S3_BUCKET;
const TENANT = 'raw-archive-test';

class MemoryObjects implements RawObjectStore {
  readonly bucket = 'memory';
  private readonly objects = new Map<string, Buffer>();
  async put(key: string, body: Buffer) { this.objects.set(key, Buffer.from(body)); }
  async get(key: string) {
    const body = this.objects.get(key);
    if (!body) throw new ObjectNotFound(key);
    return body;
  }
  async delete(key: string) { this.objects.delete(key); }
}

(PG_URL ? describe : describe.skip)('raw session archive', () => {
  let store: any;
  let sql: any;
  const gz = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef, 0x00, 0xff]);

  beforeAll(async () => {
    resetObjectStore();
    store = await createStore({ backend: 'postgres', databaseUrl: PG_URL, tenant: TENANT } as any);
    // A direct connection for the assertions about column state. The store
    // exposes no raw query, and widening its interface for a test would be the
    // wrong direction.
    sql = new pg.Pool({ connectionString: pgAdminUrl() });
    // The cases assert 'stored' for a first write, so rows a previous run left
    // on the same database would read back as 'unchanged'.
    await sql.query(`DELETE FROM raw_sessions WHERE tenant=$1`, [TENANT]);
  }, 60000);
  afterAll(async () => { await store?.close(); await sql?.end(); });

  test('a stored archive reads back byte for byte', async () => {
    expect(await store.putRawSession('s-round-trip', 'claude', 1000, gz, 4096)).toBe('stored');
    const got = await store.getRawSession('s-round-trip');
    expect(got).not.toBeNull();
    expect(Buffer.compare(got!.gz, gz)).toBe(0);
    expect(got!.size).toBe(4096);
    expect(got!.tool).toBe('claude');
  });

  test('shrink protection still refuses a smaller capture', async () => {
    await store.putRawSession('s-shrink', 'claude', 1000, gz, 8192);
    expect(await store.putRawSession('s-shrink', 'claude', 2000, gz, 10)).toBe('shrink-protected');
  });

  test('an unchanged capture is not rewritten', async () => {
    await store.putRawSession('s-same', 'claude', 1000, gz, 2048);
    expect(await store.putRawSession('s-same', 'claude', 1000, gz, 2048)).toBe('unchanged');
  });

  test('a re-synced session keeps one archive, with the newer bytes', async () => {
    await store.putRawSession('s-grow', 'claude', 1000, gz, 100);
    const grown = Buffer.concat([gz, Buffer.from([0x42, 0x43])]);
    expect(await store.putRawSession('s-grow', 'claude', 2000, grown, 200)).toBe('stored');
    expect(Buffer.compare((await store.getRawSession('s-grow'))!.gz, grown)).toBe(0);
  });

  test('a repaired copy replaces the row it was read from, also when it is smaller', async () => {
    await store.putRawSession('s-repaired', 'claude', 1000, gz, 300);
    const repaired = Buffer.concat([gz, Buffer.from([0x44])]);
    expect(await store.replaceRawSession('s-repaired', { size: 300, mtime: 1000 }, repaired, 299)).toBe(true);
    const got = await store.getRawSession('s-repaired');
    expect(got).toMatchObject({ size: 299, mtime: 1000 });
    expect(Buffer.compare(got!.gz, repaired)).toBe(0);
  });

  test('a capture that arrived during the repair stays', async () => {
    await store.putRawSession('s-raced', 'claude', 1000, gz, 300);
    const newer = Buffer.concat([gz, Buffer.from([0x45])]);
    await store.putRawSession('s-raced', 'claude', 2000, newer, 400);
    expect(await store.replaceRawSession('s-raced', { size: 300, mtime: 1000 }, gz, 299)).toBe(false);
    const got = await store.getRawSession('s-raced');
    expect(got).toMatchObject({ size: 400, mtime: 2000 });
    expect(Buffer.compare(got!.gz, newer)).toBe(0);
  });

  // The restore of November 2026 made such rows: the size and the time are there, the bytes and the key are not.
  test('a row with no bytes and no key is no archive, and the same capture fills it', async () => {
    const id = 's-restored';
    await sql.query(`INSERT INTO raw_sessions (tenant, session_id, tool, mtime, size, gz, object_key, captured_at) VALUES ($1,$2,'claude',1000,4096,NULL,'',1)`, [TENANT, id]);
    await sql.query(`INSERT INTO content_cache (tenant, id, source_type, content_json, mtime) VALUES ($1,$2,'session','{}',1000) ON CONFLICT DO NOTHING`, [TENANT, id]);
    await sql.query(`DELETE FROM sync_intents WHERE tenant=$1 AND name=$2`, [TENANT, id]);
    const listed = async () => (await store.listRawSessionVersions()).some((r: any) => r.session_id === id);
    const checked = async () => (await store.rawSessionsToCheck('v-test')).some((r: any) => r.session_id === id);
    const batch = async () => { const got: string[] = []; for await (const r of store.rawSessions([id, 's-round-trip'])) got.push(r.session_id); return got; };

    expect(await store.getRawSession(id)).toBeNull();
    expect(await store.rawSessionSource(id)).toBeNull();
    expect(await store.rawSessionRow(id)).toBeNull();
    expect((await store.rawSessionMetaMany([id])).size).toBe(0);
    expect(await batch()).toEqual(['s-round-trip']);
    expect(await listed()).toBe(false);
    expect(await checked()).toBe(false);
    expect(await store.listEnvelopesMissingRawArchive(0, 5000)).toContain(id);

    expect(await store.putRawSession(id, 'claude', 1000, gz, 4096)).toBe('stored');
    expect(Buffer.compare((await store.getRawSession(id))!.gz, gz)).toBe(0);
    expect(await listed()).toBe(true);
    expect(await checked()).toBe(true);
    expect(await batch()).toEqual([id, 's-round-trip']);
    expect(await store.listEnvelopesMissingRawArchive(0, 5000)).not.toContain(id);
  });

  test('a write with no bytes and no key is refused, and the stored archive stays', async () => {
    await store.putRawSession('s-no-bytes', 'claude', 1000, gz, 100);
    await expect(store.putRawSessionObject('s-no-bytes', 'claude', 2000, '', 200)).rejects.toThrow(/no bytes and no object key/);
    await expect(store.putRawSession('s-no-bytes', 'claude', 2000, null as any, 200)).rejects.toThrow(/no bytes and no object key/);
    expect(Buffer.compare((await store.getRawSession('s-no-bytes'))!.gz, gz)).toBe(0);
  });

  test('purge removes the archive', async () => {
    await store.putRawSession('s-purge', 'claude', 1000, gz, 512);
    await store.purgeSession('s-purge');
    expect(await store.getRawSession('s-purge')).toBeNull();
  });

  test('listRawSessionVersions reads metadata without fetching any bytes', async () => {
    await store.putRawSession('s-listed', 'claude', 4242, gz, 777);
    const row = (await store.listRawSessionVersions()).find((r: any) => r.session_id === 's-listed');
    expect(row).toMatchObject({ session_id: 's-listed', mtime: 4242, size: 777 });
  });

  describe('with object storage', () => {
    let objects: RawObjectStore;
    beforeEach(() => {
      objects = HAS_OBJECTS ? new ObjectStore(objectStoreFromEnv()!) : new MemoryObjects();
      setObjectStoreForTests(objects);
    });
    afterEach(() => resetObjectStore());

    test('the bytes leave Postgres: gz is null and the key is set', async () => {
      await store.putRawSession('s-in-object', 'codex', 1000, gz, 321);
      const { rows } = await sql.query(
        `SELECT gz IS NULL AS gz_null, object_key FROM raw_sessions WHERE tenant=$1 AND session_id=$2`,
        [TENANT, 's-in-object']);
      expect(rows[0].gz_null).toBe(true);
      // Every write has a version of its own. See putRawSession.
      expect(rows[0].object_key).toMatch(/^raw\/raw-archive-test\/s-in-object\.[0-9a-f]{16}\.gz$/);
    });

    test('a row written before the move still reads from Postgres', async () => {
      // Exactly the legacy shape: bytes in the column, no key.
      await sql.query(
        `INSERT INTO raw_sessions (tenant, session_id, tool, mtime, size, gz, object_key, captured_at)
         VALUES ($1,$2,'claude',1,64,$3,'',1)
         ON CONFLICT (tenant, session_id) DO UPDATE SET gz=excluded.gz, object_key=''`,
        [TENANT, 's-legacy', gz]);
      expect(Buffer.compare((await store.getRawSession('s-legacy'))!.gz, gz)).toBe(0);
    });

    test('purge deletes the object, not only the row', async () => {
      await store.putRawSession('s-obj-purge', 'claude', 1000, gz, 99);
      const key = (await sql.query(
        `SELECT object_key FROM raw_sessions WHERE tenant=$1 AND session_id=$2`, [TENANT, 's-obj-purge'])).rows[0].object_key;
      expect(Buffer.compare(await objects.get(key), gz)).toBe(0);
      await store.purgeSession('s-obj-purge');
      await expect(objects.get(key)).rejects.toThrow();
    });
  });
});
