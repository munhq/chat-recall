/**
 * S3-compatible object storage for the raw session archive.
 *
 * `raw_sessions.gz` held the gzipped transcript as BYTEA. On the production
 * database that column was 1232 MB of a 3564 MB database, and its heap was
 * 2.7 MB — all of it TOAST. Nothing on the read path scans it: every accessor
 * but getRawSession reads session_id, mtime, size and project_id, and
 * getRawSession fetches one row by primary key.
 *
 * WHY THE SIGNING IS HERE. The three operations this needs are PUT, GET and
 * DELETE of a single object. @aws-sdk/client-s3 brings roughly 20 MB and
 * dozens of transitive packages into a package that carries 8 dependencies,
 * and into a daemon whose resident heap is the reason the MCP relay exists.
 * SigV4 over the global fetch is ~150 lines against @noble/hashes, which is
 * already a dependency. Signature correctness is covered by the AWS-published
 * test vectors in object-store.test.ts.
 *
 * AUTHORIZATION LIVES IN POSTGRES, NOT HERE. Object storage has no row-level
 * security. The key is reachable only through a raw_sessions row, and that row
 * is behind the tenant_isolation and author_visibility policies. A caller who
 * cannot SELECT the row never learns the key, so the RLS model that protected
 * the bytes still protects them. The key is built from the tenant the store
 * was opened with, never from anything a request supplies.
 */
import { createHash } from 'node:crypto';
import { sha256 } from '@noble/hashes/sha2.js';
import { hmac } from '@noble/hashes/hmac.js';
import { promisify } from 'node:util';
import { gzip, gzipSync, gunzipSync } from 'node:zlib';

export interface ObjectStoreConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

const enc = new TextEncoder();
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
/** The native digest: 8 MiB took 5 ms, and 46 ms in JavaScript. Each upload hashes its body on the thread that answers requests. */
const sha256hex = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

/** One answered or failed call to the bucket. `ms` ends when the headers of the answer arrive. */
export interface ObjectCall { method: string; ms: number; ok: boolean }
let onCall: ((call: ObjectCall) => void) | null = null;
/** Send the time of each call to `listener`. It runs in the async context of the caller. */
export function onObjectCall(listener: ((call: ObjectCall) => void) | null): void { onCall = listener; }

async function timedFetch(url: string, init: RequestInit & { method: string }): Promise<Response> {
  const start = performance.now();
  let ok = false;
  try {
    const r = await fetch(url, init);
    ok = r.ok;
    return r;
  } finally {
    onCall?.({ method: init.method, ms: performance.now() - start, ok });
  }
}

/**
 * Read the configuration from the environment.
 *
 * Absent bucket, key or secret returns null, and the caller keeps writing the
 * bytes to Postgres. A self-hosted deployment must not be required to run
 * object storage to archive a session.
 */
export function objectStoreFromEnv(): ObjectStoreConfig | null {
  const bucket = process.env.RAW_ARCHIVE_S3_BUCKET;
  const accessKeyId = process.env.RAW_ARCHIVE_S3_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.RAW_ARCHIVE_S3_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY;
  const endpoint = process.env.RAW_ARCHIVE_S3_ENDPOINT;
  if (!bucket || !accessKeyId || !secretAccessKey || !endpoint) return null;
  return {
    endpoint: endpoint.replace(/\/+$/, ''),
    region: process.env.RAW_ARCHIVE_S3_REGION || 'us-east-1',
    bucket,
    accessKeyId,
    secretAccessKey,
  };
}

/**
 * The object key for one session's archive.
 *
 * `tenant` is the value the store was opened with, which comes from the request
 * context and never from the request body. session_id is percent-encoded so a
 * value carrying a slash cannot reach outside its tenant's prefix.
 *
 * `version` names one stored copy. putRawSession gives every write its own
 * version, so a write never replaces the bytes that the committed row names:
 * the ingest writes the archive inside its transaction, and with one key per
 * session a rolled-back request left the new bytes under the old row's size
 * and mtime. Rows written before versions existed carry the unversioned key,
 * and every reader takes the key from the row, so both shapes read.
 */
export function rawObjectKey(tenant: string, sessionId: string, version?: string): string {
  const v = version ? `.${encodeURIComponent(version)}` : '';
  return `raw/${encodeURIComponent(tenant)}/${encodeURIComponent(sessionId)}${v}.gz`;
}

/**
 * The object key for one cached envelope (`content_cache`).
 *
 * `hash` is the digest of the body, so the key names exactly one stored copy:
 * a re-sync that changes the conversation writes a new object instead of
 * replacing the bytes a committed row still names. An identical re-write
 * produces the same key and is a no-op PUT, which is why there is no random
 * version here as there is for the raw archive.
 *
 * Every segment is percent-encoded, so an id carrying a slash cannot reach
 * outside its tenant's prefix. `tenant` is the value the store was opened with,
 * never anything a request supplies.
 */
export function contentObjectKey(tenant: string, sourceType: string, id: string, hash: string): string {
  return `content/${encodeURIComponent(tenant)}/${encodeURIComponent(sourceType)}/${encodeURIComponent(id)}.${hash}.json.gz`;
}

/** The content digest that versions a cached object. */
export function contentDigest(text: string): string { return sha256hex(text); }

/** A cached envelope is JSON text; gzip takes its ~82 KB down to a few KB. */
export function gzipText(text: string): Buffer { return gzipSync(Buffer.from(text, 'utf8')); }
const gzipInPool = promisify(gzip);
/** The same bytes as gzipText, compressed on the thread pool. */
export function gzipTextAsync(text: string): Promise<Buffer> { return gzipInPool(Buffer.from(text, 'utf8')); }
export function gunzipText(body: Buffer): string { return gunzipSync(body).toString('utf8'); }

/**
 * Read a cached body from the store its row names.
 *
 * Rows written before object storage existed carry the body in `content_json`
 * and no key, and they keep working. A keyed row is read from the bucket. If
 * that read fails but the row still carries a body (the win during a move),
 * the body in Postgres wins over an error, so a bucket hiccup cannot lose a
 * conversation that is duplicated in the row.
 */
export async function readCachedBody(row: { content_json?: string | null; object_key?: string | null }): Promise<string | null> {
  if (row.object_key) {
    const store = getObjectStore();
    if (!store) {
      throw new Error(`cached content ${row.object_key} is in object storage, which this server has no configuration for`);
    }
    try {
      return gunzipText(await store.get(row.object_key));
    } catch (e) {
      if (row.content_json) return row.content_json;
      throw e;
    }
  }
  return row.content_json || null;
}

/** Every character S3 leaves unreserved in a path segment. */
function uriEncodeSegment(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** A key is signed segment by segment, because the slashes are path separators. */
function canonicalPath(bucket: string, key: string): string {
  return `/${uriEncodeSegment(bucket)}/${key.split('/').map(uriEncodeSegment).join('/')}`;
}

type Method = 'PUT' | 'GET' | 'DELETE' | 'HEAD' | 'POST';

/** Query parameters in SigV4 canonical form: encoded, sorted by name. */
function canonicalQuery(query: Record<string, string>): string {
  return Object.keys(query).sort()
    .map((k) => `${uriEncodeSegment(k)}=${uriEncodeSegment(query[k])}`)
    .join('&');
}

function signingKeyFor(cfg: ObjectStoreConfig, dateStamp: string): Uint8Array {
  let key = hmac(sha256, enc.encode(`AWS4${cfg.secretAccessKey}`), enc.encode(dateStamp));
  for (const part of [cfg.region, 's3', 'aws4_request']) key = hmac(sha256, key, enc.encode(part));
  return key;
}

const amzDateOf = (now: Date) => now.toISOString().replace(/[:-]|\.\d{3}/g, '');

/**
 * Sign one request with AWS Signature Version 4.
 *
 * UNSIGNED-PAYLOAD is not used: the body hash goes into the signature, so a
 * proxy cannot alter an archive in flight without invalidating it.
 */
export function signRequest(
  cfg: ObjectStoreConfig,
  method: Method,
  key: string,
  body: Uint8Array,
  now = new Date(),
  query: Record<string, string> = {},
): { url: string; headers: Record<string, string> } {
  const amzDate = amzDateOf(now);
  const dateStamp = amzDate.slice(0, 8);
  const host = new URL(cfg.endpoint).host;
  const path = canonicalPath(cfg.bucket, key);
  const payloadHash = sha256hex(body);
  const qs = canonicalQuery(query);

  const headers: Record<string, string> = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  const signedHeaders = Object.keys(headers).sort().join(';');
  const canonicalHeaders = Object.keys(headers).sort().map((h) => `${h}:${headers[h]}\n`).join('');
  const canonicalRequest = [method, path, qs, canonicalHeaders, signedHeaders, payloadHash].join('\n');

  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  const signature = hex(hmac(sha256, signingKeyFor(cfg, dateStamp), enc.encode(stringToSign)));

  headers.authorization =
    `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { url: `${cfg.endpoint}${path}${qs ? `?${qs}` : ''}`, headers };
}

/**
 * A presigned URL: the signature travels in the query, so whoever holds the URL
 * can make this one request until it expires, with no credentials of its own.
 * Only `host` is signed, and the payload is UNSIGNED-PAYLOAD, because the
 * holder sends a body the signer has not seen.
 */
export function presignUrl(
  cfg: ObjectStoreConfig,
  method: Method,
  key: string,
  expiresSec: number,
  now = new Date(),
  query: Record<string, string> = {},
): string {
  const amzDate = amzDateOf(now);
  const dateStamp = amzDate.slice(0, 8);
  const host = new URL(cfg.endpoint).host;
  const path = canonicalPath(cfg.bucket, key);
  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const q: Record<string, string> = {
    ...query,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${cfg.accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresSec),
    'X-Amz-SignedHeaders': 'host',
  };
  const qs = canonicalQuery(q);
  const canonicalRequest = [method, path, qs, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  const signature = hex(hmac(sha256, signingKeyFor(cfg, dateStamp), enc.encode(stringToSign)));
  return `${cfg.endpoint}${path}?${qs}&X-Amz-Signature=${signature}`;
}

/** The text of one XML element, or null. S3's replies here are small and flat. */
function xmlText(xml: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  return m ? m[1] : null;
}

const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Thrown so a caller can tell "the object is not there" from "the store is broken". */
export class ObjectNotFound extends Error {}

/** The size of one part of a streamed write. S3 takes no part under 5 MiB, except the last one. */
const PUT_PART_BYTES = 8 * 1024 * 1024;

export class ObjectStore {
  constructor(private readonly cfg: ObjectStoreConfig) {}

  /** The bucket, for a log line that says where an archive went. */
  get bucket(): string { return this.cfg.bucket; }

  async put(key: string, body: Buffer): Promise<void> {
    const bytes = new Uint8Array(body);
    const { url, headers } = signRequest(this.cfg, 'PUT', key, bytes);
    const r = await timedFetch(url, { method: 'PUT', headers, body: bytes });
    if (!r.ok) throw new Error(`object PUT ${key} failed: ${r.status} ${(await r.text()).slice(0, 200)}`);
  }

  /** A small object as one buffer: a segment of a view, or an archive that is listed as small. */
  async get(key: string): Promise<Buffer> {
    const chunks: Uint8Array[] = [];
    for await (const chunk of await this.getStream(key)) chunks.push(chunk);
    return Buffer.concat(chunks);
  }

  /** The bytes of an object as they arrive, for an object that is too large to hold. */
  async getStream(key: string): Promise<AsyncIterable<Uint8Array>> {
    const { url, headers } = signRequest(this.cfg, 'GET', key, new Uint8Array());
    const r = await timedFetch(url, { method: 'GET', headers });
    if (r.status === 404) throw new ObjectNotFound(key);
    if (!r.ok || !r.body) throw new Error(`object GET ${key} failed: ${r.status} ${(await r.text()).slice(0, 200)}`);
    return r.body as unknown as AsyncIterable<Uint8Array>;
  }

  /**
   * Store the bytes of `source`, with one part of PUT_PART_BYTES in memory. The object
   * exists only after the last part, so a source that fails leaves no object.
   */
  async putStream(key: string, source: AsyncIterable<Uint8Array>): Promise<void> {
    let held: Uint8Array[] = [];
    let bytes = 0;
    let uploadId = '';
    const parts: Array<{ partNumber: number; etag: string }> = [];
    const sendPart = async (): Promise<void> => {
      const body = Buffer.concat(held);
      held = [];
      bytes = 0;
      uploadId ||= await this.createMultipart(key);
      const partNumber = parts.length + 1;
      const { url, headers } = signRequest(this.cfg, 'PUT', key, body, new Date(), { partNumber: String(partNumber), uploadId });
      const r = await timedFetch(url, { method: 'PUT', headers, body });
      const etag = r.headers.get('etag');
      if (!r.ok || !etag) throw new Error(`object part ${partNumber} of ${key} failed: ${r.status} ${(await r.text()).slice(0, 200)}`);
      await r.text();   // empty: this gives the connection back
      parts.push({ partNumber, etag });
    };
    try {
      for await (const chunk of source) {
        held.push(chunk);
        bytes += chunk.byteLength;
        if (bytes >= PUT_PART_BYTES) await sendPart();
      }
      if (!uploadId) return await this.put(key, Buffer.concat(held));
      if (bytes > 0) await sendPart();
      await this.completeMultipart(key, uploadId, parts);
    } catch (e) {
      if (uploadId) await this.abortMultipart(key, uploadId).catch(() => { /* the bucket drops an old upload */ });
      throw e;
    }
  }

  /** A key that is already gone reports success, so a repeated purge is safe. */
  async delete(key: string): Promise<void> {
    const { url, headers } = signRequest(this.cfg, 'DELETE', key, new Uint8Array());
    const r = await timedFetch(url, { method: 'DELETE', headers });
    if (!r.ok && r.status !== 404) throw new Error(`object DELETE ${key} failed: ${r.status}`);
  }

  /** The object's size in bytes, or null when it does not exist. */
  async size(key: string): Promise<number | null> {
    const { url, headers } = signRequest(this.cfg, 'HEAD', key, new Uint8Array());
    const r = await timedFetch(url, { method: 'HEAD', headers });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`object HEAD ${key} failed: ${r.status}`);
    return Number(r.headers.get('content-length'));
  }

  // ── Multipart upload: the client PUTs each part to a presigned URL ──

  /** Start a multipart upload and return its id. */
  async createMultipart(key: string): Promise<string> {
    const { url, headers } = signRequest(this.cfg, 'POST', key, new Uint8Array(), new Date(), { uploads: '' });
    const r = await timedFetch(url, { method: 'POST', headers });
    const text = await r.text();
    const id = xmlText(text, 'UploadId');
    if (!r.ok || !id) throw new Error(`multipart create ${key} failed: ${r.status} ${text.slice(0, 200)}`);
    return id;
  }

  /** A URL the holder can PUT part `partNumber` (1-based) to, for `expiresSec`. */
  presignPart(key: string, uploadId: string, partNumber: number, expiresSec: number): string {
    return presignUrl(this.cfg, 'PUT', key, expiresSec, new Date(), { partNumber: String(partNumber), uploadId });
  }

  /** A URL the holder can PUT the whole object to, for `expiresSec`. */
  presignPut(key: string, expiresSec: number): string {
    return presignUrl(this.cfg, 'PUT', key, expiresSec);
  }

  /** Join the parts into the object. `etag` is what each part PUT returned. */
  async completeMultipart(key: string, uploadId: string, parts: Array<{ partNumber: number; etag: string }>): Promise<void> {
    const xml = `<CompleteMultipartUpload>${[...parts].sort((a, b) => a.partNumber - b.partNumber)
      .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${xmlEscape(p.etag)}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
    const body = enc.encode(xml);
    const { url, headers } = signRequest(this.cfg, 'POST', key, body, new Date(), { uploadId });
    const r = await timedFetch(url, { method: 'POST', headers, body });
    const text = await r.text();
    // S3 can answer 200 with an <Error> body when the join fails late.
    if (!r.ok || /<Error>/.test(text)) throw new Error(`multipart complete ${key} failed: ${r.status} ${text.slice(0, 200)}`);
  }

  /** Discard an upload and its parts. One that is already gone reports success. */
  async abortMultipart(key: string, uploadId: string): Promise<void> {
    const { url, headers } = signRequest(this.cfg, 'DELETE', key, new Uint8Array(), new Date(), { uploadId });
    const r = await timedFetch(url, { method: 'DELETE', headers });
    if (!r.ok && r.status !== 404) throw new Error(`multipart abort ${key} failed: ${r.status}`);
  }
}

/** What the raw archive uses: put, get, delete, and the bucket name for log lines. */
export type RawObjectStore = Pick<ObjectStore, 'put' | 'get' | 'delete' | 'bucket'>
  & Partial<Pick<ObjectStore, 'size' | 'getStream' | 'putStream' | 'createMultipart' | 'presignPart' | 'presignPut' | 'completeMultipart' | 'abortMultipart'>>;

let cached: RawObjectStore | null | undefined;
/** The process-wide store, or null when the environment configures none. */
export function getObjectStore(): RawObjectStore | null {
  if (cached === undefined) {
    const cfg = objectStoreFromEnv();
    cached = cfg ? new ObjectStore(cfg) : null;
  }
  return cached;
}
/** Test seam: forget the memoized store so the next call re-reads the env. */
export function resetObjectStore(): void { cached = undefined; }
/** Test seam: use this store until the next resetObjectStore(). */
export function setObjectStoreForTests(store: RawObjectStore | null): void { cached = store; }
