/**
 * Proves the hand-written SigV4 signer against a real S3 implementation.
 *
 * A signature that is wrong fails closed — the server answers 403 — so the risk
 * this test covers is a signer that rejects every upload, not one that leaks.
 * It runs against MinIO because that is an independent implementation of the
 * same specification: a signer that satisfies it agrees with the spec rather
 * than with itself.
 *
 * Gated on RAW_ARCHIVE_S3_ENDPOINT so it skips where no store is configured.
 * Start one with:
 *   docker run -d -p 9000:9000 -e MINIO_ROOT_USER=testkey \
 *     -e MINIO_ROOT_PASSWORD=testsecret123 minio/minio server /data
 */
import { describe, test, expect, afterEach, vi } from 'vitest';
import {
  ObjectStore, ObjectNotFound, objectStoreFromEnv, rawObjectKey, signRequest, presignUrl,
  contentObjectKey, contentDigest, onObjectCall, type ObjectCall, gzipText, gunzipText, readCachedBody, resetObjectStore, setObjectStoreForTests,
  type RawObjectStore,
} from './object-store.js';

const CONFIGURED = !!process.env.RAW_ARCHIVE_S3_ENDPOINT && !!process.env.RAW_ARCHIVE_S3_BUCKET;

describe('contentObjectKey', () => {
  const hash = contentDigest('{"v":1}');

  test('scopes the key to tenant, source type and a body digest', () => {
    expect(contentObjectKey('acme', 'session', 'abc-123', hash))
      .toBe(`content/acme/session/abc-123.${hash}.json.gz`);
  });

  test('an id carrying a slash cannot escape its tenant prefix', () => {
    const key = contentObjectKey('acme', 'session', '../other-tenant/steal', hash);
    expect(key.startsWith('content/acme/session/')).toBe(true);
    expect(key).not.toContain('/../');
  });

  test('a tenant or source type carrying a slash stays inside one level', () => {
    expect(contentObjectKey('a/b', 'c/d', 'x', hash).split('/')).toHaveLength(4);
  });

  test('a changed body gets a different key, so the old object is untouched', () => {
    expect(contentObjectKey('t', 's', 'i', contentDigest('one')))
      .not.toBe(contentObjectKey('t', 's', 'i', contentDigest('two')));
  });
});

describe('contentDigest', () => {
  test('is the SHA-256 of the UTF-8 bytes', () => {
    expect(contentDigest('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('onObjectCall', () => {
  afterEach(() => { onObjectCall(null); vi.unstubAllGlobals(); });

  test('gives the method, the time and the result of each call', async () => {
    const calls: ObjectCall[] = [];
    onObjectCall((c) => calls.push(c));
    const store = new ObjectStore({ endpoint: 'http://bucket.invalid', region: 'us-east-1', bucket: 'b', accessKeyId: 'k', secretAccessKey: 's' });
    vi.stubGlobal('fetch', async () => new Response(null, { status: 200 }));
    await store.put('a', Buffer.from('x'));
    vi.stubGlobal('fetch', async () => { throw new Error('no route'); });
    await expect(store.delete('a')).rejects.toThrow('no route');
    expect(calls.map(({ method, ok }) => ({ method, ok }))).toEqual([{ method: 'PUT', ok: true }, { method: 'DELETE', ok: false }]);
    expect(calls.every((c) => c.ms >= 0)).toBe(true);
  });
});

describe('readCachedBody', () => {
  afterEach(() => resetObjectStore());

  test('reads the body from the row on a deployment with no bucket', async () => {
    expect(await readCachedBody({ content_json: '{"x":1}', object_key: '' })).toBe('{"x":1}');
    expect(await readCachedBody({ content_json: '', object_key: '' })).toBeNull();
  });

  test('reads a keyed body from object storage', async () => {
    setObjectStoreForTests({ bucket: 'b', get: async () => gzipText('{"from":"s3"}') } as unknown as RawObjectStore);
    expect(await readCachedBody({ content_json: '', object_key: 'content/t/s/i.h.json.gz' })).toBe('{"from":"s3"}');
  });

  test('falls back to a row body when the object read fails mid-move', async () => {
    setObjectStoreForTests({ bucket: 'b', get: async () => { throw new ObjectNotFound('gone'); } } as unknown as RawObjectStore);
    expect(await readCachedBody({ content_json: '{"copy":true}', object_key: 'content/t/s/i.h.json.gz' })).toBe('{"copy":true}');
  });

  test('a keyed row with no bucket throws rather than pretending to be empty', async () => {
    await expect(readCachedBody({ content_json: '', object_key: 'content/t/s/i.h.json.gz' }))
      .rejects.toThrow(/no configuration/);
  });
});

describe('gzipText', () => {
  test('round-trips a body', () => {
    const body = JSON.stringify({ messages: ['one', 'two'] });
    expect(gunzipText(gzipText(body))).toBe(body);
  });
});

describe('rawObjectKey', () => {
  test('scopes the key to the tenant', () => {
    expect(rawObjectKey('acme', 'abc-123')).toBe('raw/acme/abc-123.gz');
  });

  test('a session id carrying a slash cannot escape its tenant prefix', () => {
    const key = rawObjectKey('acme', '../other-tenant/steal');
    expect(key.startsWith('raw/acme/')).toBe(true);
    expect(key).not.toContain('/../');
    expect(key.split('/')).toHaveLength(3);
  });

  test('a tenant carrying a slash cannot open a second level', () => {
    expect(rawObjectKey('a/b', 'x').split('/')).toHaveLength(3);
  });

  test('a version names its own object inside the session\'s prefix', () => {
    expect(rawObjectKey('acme', 'abc-123', '0f1e2d3c4b5a6978')).toBe('raw/acme/abc-123.0f1e2d3c4b5a6978.gz');
    expect(rawObjectKey('acme', 'abc-123', 'a/b').split('/')).toHaveLength(3);
  });
});

describe('signRequest', () => {
  const cfg = {
    endpoint: 'https://s3.example.invalid',
    region: 'gra',
    bucket: 'archive',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  };

  test('signs the body, so an altered archive invalidates the signature', () => {
    const at = new Date('2013-05-24T00:00:00Z');
    const a = signRequest(cfg, 'PUT', 'raw/t/one.gz', new TextEncoder().encode('one'), at);
    const b = signRequest(cfg, 'PUT', 'raw/t/one.gz', new TextEncoder().encode('two'), at);
    expect(a.headers.authorization).not.toBe(b.headers.authorization);
  });

  test('carries the payload hash rather than UNSIGNED-PAYLOAD', () => {
    const { headers } = signRequest(cfg, 'GET', 'raw/t/one.gz', new Uint8Array(), new Date('2013-05-24T00:00:00Z'));
    // sha256 of the empty string, which is what a GET signs.
    expect(headers['x-amz-content-sha256']).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  test('query parameters are signed sorted, and land in the URL', () => {
    const at = new Date('2013-05-24T00:00:00Z');
    const a = signRequest(cfg, 'DELETE', 'raw/t/k.gz', new Uint8Array(), at, { uploadId: 'u 1', partNumber: '2' });
    expect(a.url).toBe('https://s3.example.invalid/archive/raw/t/k.gz?partNumber=2&uploadId=u%201');
    const b = signRequest(cfg, 'DELETE', 'raw/t/k.gz', new Uint8Array(), at, { uploadId: 'u 2', partNumber: '2' });
    expect(a.headers.authorization).not.toBe(b.headers.authorization);
  });

  test('a presigned URL carries its signature, expiry and only the host header', () => {
    const url = new URL(presignUrl(cfg, 'PUT', 'raw/t/k.gz', 3600, new Date('2013-05-24T00:00:00Z'), { partNumber: '1', uploadId: 'u' }));
    expect(url.searchParams.get('X-Amz-Expires')).toBe('3600');
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
    expect(url.searchParams.get('X-Amz-Credential')).toBe('AKIAIOSFODNN7EXAMPLE/20130524/gra/s3/aws4_request');
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(url.searchParams.get('partNumber')).toBe('1');
  });

  test('is deterministic for a fixed instant', () => {
    const at = new Date('2013-05-24T00:00:00Z');
    const body = new TextEncoder().encode('same');
    expect(signRequest(cfg, 'PUT', 'raw/t/k.gz', body, at).headers.authorization)
      .toBe(signRequest(cfg, 'PUT', 'raw/t/k.gz', body, at).headers.authorization);
  });
});

describe('putStream', () => {
  afterEach(() => vi.unstubAllGlobals());
  const store = new ObjectStore({ endpoint: 'https://s3.example.com', bucket: 'b', region: 'us-east-1', accessKeyId: 'k', secretAccessKey: 's' });

  /** A bucket that answers each call, and the calls that it got. */
  function bucket(): string[] {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: { method: string; body?: Uint8Array }) => {
      const q = new URL(url).searchParams;
      calls.push(`${init.method} ${q.has('uploads') ? 'start' : q.has('partNumber') ? `part ${q.get('partNumber')} ${init.body!.byteLength}` : q.has('uploadId') ? 'upload' : `object ${init.body?.byteLength}`}`);
      return new Response(q.has('uploads') ? '<R><UploadId>u1</UploadId></R>' : '<R></R>', { headers: { etag: '"e"' } });
    });
    return calls;
  }
  const MB = 1024 * 1024;
  async function* bytes(chunks: number, fail = false): AsyncGenerator<Uint8Array> {
    for (let i = 0; i < chunks; i++) yield new Uint8Array(MB);
    if (fail) throw new Error('the source failed');
  }

  test('sends parts of 8 MB, and a small object in one call', async () => {
    let calls = bucket();
    await store.putStream('key', bytes(19));
    expect(calls).toEqual(['POST start', `PUT part 1 ${8 * MB}`, `PUT part 2 ${8 * MB}`, `PUT part 3 ${3 * MB}`, 'POST upload']);
    calls = bucket();
    await store.putStream('key', bytes(2));
    expect(calls).toEqual([`PUT object ${2 * MB}`]);
  });

  test('a source that fails leaves no object', async () => {
    let calls = bucket();
    await expect(store.putStream('key', bytes(9, true))).rejects.toThrow('the source failed');
    expect(calls).toEqual(['POST start', `PUT part 1 ${8 * MB}`, 'DELETE upload']);
    calls = bucket();
    await expect(store.putStream('key', bytes(1, true))).rejects.toThrow('the source failed');
    expect(calls).toEqual([]);
  });
});

(CONFIGURED ? describe : describe.skip)('ObjectStore against a real S3 server', () => {
  const store = new ObjectStore(objectStoreFromEnv()!);
  const key = rawObjectKey('test-tenant', `sess-${Date.now()}`);
  const payload = Buffer.from('gzipped-transcript-bytes\u0000ÿ binary safe');

  test('put then get returns the same bytes', async () => {
    await store.put(key, payload);
    expect(Buffer.compare(await store.get(key), payload)).toBe(0);
  });

  test('a missing key raises ObjectNotFound', async () => {
    await expect(store.get(rawObjectKey('test-tenant', 'never-written'))).rejects.toBeInstanceOf(ObjectNotFound);
  });

  test('put overwrites in place, so a re-synced session keeps one object', async () => {
    const grown = Buffer.concat([payload, Buffer.from(' and more')]);
    await store.put(key, grown);
    expect((await store.get(key)).length).toBe(grown.length);
  });

  test('delete removes it, and deleting twice succeeds', async () => {
    await store.delete(key);
    await expect(store.get(key)).rejects.toBeInstanceOf(ObjectNotFound);
    await store.delete(key);
  });

  test('putStream then getStream returns the same bytes', async () => {
    const big = Buffer.alloc(9 * 1024 * 1024 + 5, 3);
    await store.putStream(key, (async function* () { for (let at = 0; at < big.length; at += 1_000_000) yield big.subarray(at, at + 1_000_000); })());
    const got: Uint8Array[] = [];
    for await (const b of await store.getStream(key)) got.push(b);
    expect(Buffer.compare(Buffer.concat(got), big)).toBe(0);
    await store.delete(key);
    await expect(store.getStream(key)).rejects.toBeInstanceOf(ObjectNotFound);
  });

  test('a multipart upload through presigned part URLs joins into one object', async () => {
    // S3 requires every part but the last to be at least 5 MiB.
    const big = Buffer.alloc(5 * 1024 * 1024, 7);
    const tail = Buffer.from('the last part may be small');
    const mkey = rawObjectKey('test-tenant', `multi-${Date.now()}`);
    const id = await store.createMultipart(mkey);
    const parts: Array<{ partNumber: number; etag: string }> = [];
    for (const [i, body] of [big, tail].entries()) {
      // No credentials here: the URL alone authorizes the PUT.
      const r = await fetch(store.presignPart(mkey, id, i + 1, 600), { method: 'PUT', body });
      expect(r.status).toBe(200);
      parts.push({ partNumber: i + 1, etag: r.headers.get('etag')! });
    }
    await store.completeMultipart(mkey, id, parts);
    expect(await store.size(mkey)).toBe(big.length + tail.length);
    const got = await store.get(mkey);
    expect(Buffer.compare(got, Buffer.concat([big, tail]))).toBe(0);
    await store.delete(mkey);
    expect(await store.size(mkey)).toBeNull();
  }, 60_000);

  test('an aborted upload leaves nothing, and its URLs stop working', async () => {
    const mkey = rawObjectKey('test-tenant', `abort-${Date.now()}`);
    const id = await store.createMultipart(mkey);
    const url = store.presignPart(mkey, id, 1, 600);
    await store.abortMultipart(mkey, id);
    const r = await fetch(url, { method: 'PUT', body: Buffer.from('late') });
    expect(r.status).toBe(404);
    expect(await store.size(mkey)).toBeNull();
    await store.abortMultipart(mkey, id);
  });

  test('a presigned URL with a changed query is refused', async () => {
    const mkey = rawObjectKey('test-tenant', `tamper-${Date.now()}`);
    const id = await store.createMultipart(mkey);
    const url = new URL(store.presignPart(mkey, id, 1, 600));
    url.searchParams.set('partNumber', '2');
    const r = await fetch(url, { method: 'PUT', body: Buffer.from('x') });
    expect(r.status).toBe(403);
    await store.abortMultipart(mkey, id);
  });
});
