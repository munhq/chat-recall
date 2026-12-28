/**
 * The archives that a collector puts into object storage before its sync request.
 *
 * An archive in the request (`raw_b64`) is in the memory of the server as base64 text,
 * as gzipped bytes and as the parsed body of the request at one time. Here the collector
 * asks for one key and one presigned URL for each archive of a batch, sends the bytes to
 * the bucket, and names the key in the request (`raw_key`). The server then reads the
 * object as a stream.
 *
 * The record of a key lives in kv_store (tenant-scoped by RLS). The ingest locks it in
 * its own transaction and marks it as the last write, so the key of a request that fails
 * stays valid, and a request that the collector sends again after a timeout finds that
 * the archive is done.
 */
import { randomBytes } from 'node:crypto';
import type { StorageDriver } from '@chat-recall/engine/core/store/driver.js';
import { ObjectNotFound, rawObjectKey, type RawObjectStore } from '@chat-recall/engine/core/store/object-store.js';
import { runAfterCommit } from '@chat-recall/engine/core/store/after-commit.js';
import type { ArchiveBytes } from '@chat-recall/engine/transcript/index.js';
import { createLogger } from '@chat-recall/engine/core/logger.js';
import type { UploadReply } from './raw-upload.js';

const log = createLogger('raw-key');

const KV_SCOPE = 'raw_key';
/** The value of a key whose archive an ingest has read. */
const TAKEN = '{"taken":true}';
/** The largest archive, gzipped. A larger one goes up in parts after the sync (raw-upload.ts). */
export const RAW_KEY_MAX_BYTES = 8 * 1024 * 1024;
/** The sessions of one sync request at most (CHAT_RECALL_INGEST_MAX_CONVERSATIONS). */
const MAX_ARCHIVES = 100;
const URL_EXPIRES_SEC = 3600;
/** The gzipped bytes that a request reads ahead and holds. A larger archive is read when its turn comes. */
const READ_AHEAD_BYTES = 4 * 1024 * 1024;
const STALE_MS = 24 * 60 * 60 * 1000;
const SWEEP_EVERY_MS = 10 * 60 * 1000;
const SWEEP_KEYS = 500;

interface KeyRecord { sessionId: string; objectKey: string; gzSize: number }

type DirectStore = Pick<RawObjectStore, 'delete'> & Required<Pick<RawObjectStore, 'presignPut' | 'getStream'>>;

/** The object store when a collector can send to it directly, else null. */
export function directStore(objects: RawObjectStore | null): DirectStore | null {
  return objects?.presignPut && objects.getStream ? objects as DirectStore : null;
}

const record = (value: string): KeyRecord | null => (value === TAKEN ? null : JSON.parse(value) as KeyRecord);

async function deleteObjects(objects: DirectStore, keys: string[]): Promise<void> {
  const done = await Promise.allSettled(keys.map((key) => objects.delete(key)));
  const failed = done.filter((d) => d.status === 'rejected');
  if (failed.length > 0) log.warn({ failed: failed.length, err: (failed[0] as PromiseRejectedResult).reason }, 'uploaded archives not deleted');
}

const swept = new Map<string, number>();
/** Remove the keys of a day ago, and the objects that no ingest read. */
async function sweepKeys(store: StorageDriver, objects: DirectStore, tenant: string): Promise<void> {
  const now = Date.now();
  if (now - (swept.get(tenant) ?? 0) < SWEEP_EVERY_MS) return;
  swept.set(tenant, now);
  const old = await store.kvKeysBefore(KV_SCOPE, now - STALE_MS, SWEEP_KEYS);
  if (old.length === 0) return;
  // An ingest that reads one of these keys at the same time keeps its object.
  const values = await store.withTransaction(async () => {
    const locked = await store.kvLockMany(KV_SCOPE, old);
    await store.kvDeleteMany(KV_SCOPE, old);
    return locked;
  });
  await deleteObjects(objects, [...values.values()].flatMap((v) => record(v)?.objectKey ?? []));
}

/** The gzipped bytes that a request for keys announces, or null when the request is not correct. */
export function announcedBytes(body: Record<string, unknown>): number | null {
  if (!Array.isArray(body.archives) || body.archives.length === 0 || body.archives.length > MAX_ARCHIVES) return null;
  let total = 0;
  for (const a of body.archives as Array<{ session_id?: unknown; gz_size?: unknown } | null>) {
    if (typeof a?.session_id !== 'string' || !a.session_id || a.session_id.length > 256) return null;
    if (typeof a.gz_size !== 'number' || !Number.isSafeInteger(a.gz_size) || a.gz_size <= 0 || a.gz_size > RAW_KEY_MAX_BYTES) return null;
    total += a.gz_size;
  }
  return total;
}

/** One key and one URL for each archive of `body.archives`, in the same order. */
export async function issueRawKeys(store: StorageDriver, objects: DirectStore, tenant: string, body: Record<string, unknown>): Promise<UploadReply> {
  if (announcedBytes(body) === null) {
    return { status: 400, body: { error: `archives: 1 to ${MAX_ARCHIVES} entries with session_id and gz_size, each up to ${RAW_KEY_MAX_BYTES} bytes` } };
  }
  await sweepKeys(store, objects, tenant);
  const issued = (body.archives as Array<{ session_id: string; gz_size: number }>).map((a) => ({
    key: randomBytes(16).toString('hex'),
    record: { sessionId: a.session_id, gzSize: a.gz_size, objectKey: rawObjectKey(tenant, a.session_id, randomBytes(8).toString('hex')) } satisfies KeyRecord,
  }));
  await store.kvSetMany(KV_SCOPE, issued.map((i) => ({ key: i.key, value: JSON.stringify(i.record) })));
  return { status: 200, body: { uploads: issued.map((i) => ({ raw_key: i.key, url: objects.presignPut(i.record.objectKey, URL_EXPIRES_SEC) })) } };
}

/** The archive of one session as the ingest reads it. `open` gives the gzipped bytes from their start at each call. */
export interface SentArchive {
  gzSize: number;
  open: () => Promise<ArchiveBytes>;
  /** The object that holds the bytes, for an archive that came by key. */
  objectKey?: string;
}

/** The archives of one request that came by key. */
export class KeyedArchives {
  private constructor(private readonly objects: DirectStore | null, private readonly records: Map<string, KeyRecord | null>) {}

  private readonly kept = new Set<string>();
  /** A read that failed for a reason that a new request can pass. */
  private failure: unknown = null;
  /** The archives that the request reads ahead. A read that failed gives its error to the reader of the archive. */
  private readonly ahead = new Map<string, Promise<{ bytes: Buffer } | { error: unknown }>>();

  /**
   * Start to read the archives while the transaction reads its rows, all at the same
   * time. One after the other, the reads took 408 ms of the average slow sync on 2026-12-28.
   */
  readAhead(keys: string[]): void {
    const objects = this.objects;
    if (!objects) return;
    let room = READ_AHEAD_BYTES;
    for (const key of keys) {
      const found = this.records.get(key);
      if (!found || found.gzSize > room || this.ahead.has(found.objectKey)) continue;
      room -= found.gzSize;
      this.ahead.set(found.objectKey, (async () => {
        try {
          const parts: Uint8Array[] = [];
          for await (const chunk of await objects.getStream(found.objectKey)) parts.push(chunk);
          return { bytes: Buffer.concat(parts) };
        } catch (error) { return { error }; }
      })());
    }
  }

  /** Lock the keys of a request. Call it in the transaction of the ingest. */
  static async lock(store: StorageDriver, objects: RawObjectStore | null, keys: string[]): Promise<KeyedArchives> {
    const values = keys.length > 0 ? await store.kvLockMany(KV_SCOPE, keys) : new Map<string, string>();
    return new KeyedArchives(directStore(objects), new Map([...values].map(([key, value]) => [key, record(value)])));
  }

  /** The archive of a key, `done` when an earlier request stored it, or null for a key that this session does not have. */
  get(key: string, sessionId: string): SentArchive | 'done' | null {
    const found = this.records.get(key);
    if (found === null) return 'done';
    const objects = this.objects;
    if (!found || !objects || found.sessionId !== sessionId) {
      log.warn({ session: sessionId }, 'the request names an archive key that this session does not have');
      return null;
    }
    return { gzSize: found.gzSize, objectKey: found.objectKey, open: async () => this.bytes(objects, found) };
  }

  private async *bytes(objects: DirectStore, { objectKey, gzSize }: KeyRecord): AsyncGenerator<Uint8Array> {
    let size = 0;
    try {
      const held = await this.ahead.get(objectKey);
      if (held && 'error' in held) throw held.error;
      for await (const chunk of held ? [held.bytes] : await objects.getStream(objectKey)) { size += chunk.byteLength; yield chunk; }
    } catch (e) {
      if (!(e instanceof ObjectNotFound)) this.failure = e;
      throw e;
    }
    if (size !== gzSize) throw new Error(`the uploaded archive is ${size} bytes, not the ${gzSize} announced`);
  }

  /** The row of the session names this object now. */
  keep(objectKey: string): void { this.kept.add(objectKey); }

  /** Fail the request when the storage did not answer: its transaction ends, and the collector sends the key again. */
  throwIfUnread(): void {
    if (this.failure) throw new Error('the archive cannot be read from object storage', { cause: this.failure });
  }

  /** Mark the keys as read. Call it as the last write of the transaction. */
  async markTaken(store: StorageDriver): Promise<void> {
    const read = [...this.records].filter(([, r]) => r !== null);
    if (read.length > 0) await store.kvSetMany(KV_SCOPE, read.map(([key]) => ({ key, value: TAKEN })));
  }

  /** The gzipped bytes of all the archives. */
  get gzBytes(): number { return [...this.records.values()].reduce((n, r) => n + (r?.gzSize ?? 0), 0); }

  /** Delete the objects that no row names, in the background. Call it after the commit. */
  deleteRest(): void {
    const rest = [...this.records.values()].flatMap((r) => (r && !this.kept.has(r.objectKey) ? [r.objectKey] : []));
    const objects = this.objects;
    if (objects && rest.length > 0) runAfterCommit([{ run: () => deleteObjects(objects, rest) }]);
  }
}
