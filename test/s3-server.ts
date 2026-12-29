/**
 * An S3 server in memory, for the tests that need object storage: PUT, GET, HEAD, DELETE and multipart uploads.
 *
 * It computes the AWS Signature Version 4 of each request with node:crypto, apart from the code of the app, and answers 403
 * when the signature, the hash of the body or the time limit of a presigned URL is wrong.
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

const ACCESS_KEY = 'test';
const SECRET_KEY = 'test-secret';
const BUCKET = 'archives';
const REGION = 'us-east-1';

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest();
const etagOf = (body: Buffer) => `"${createHash('md5').update(body).digest('hex')}"`;

/** Why the request is refused, or null when its signature is right. */
function refusal(req: IncomingMessage, url: URL, body: Buffer): string | null {
  const presigned = url.searchParams.get('X-Amz-Signature');
  const auth = /Credential=([^,]+), SignedHeaders=([^,]+), Signature=(\w+)/.exec(req.headers.authorization ?? '');
  if (!presigned && !auth) return 'no signature';
  const credential = presigned ? url.searchParams.get('X-Amz-Credential')! : auth![1];
  const signedHeaders = presigned ? url.searchParams.get('X-Amz-SignedHeaders')! : auth![2];
  const date = presigned ? url.searchParams.get('X-Amz-Date')! : String(req.headers['x-amz-date']);
  const payload = presigned ? 'UNSIGNED-PAYLOAD' : String(req.headers['x-amz-content-sha256']);
  if (!presigned && payload !== sha256(body)) return 'the hash of the body is wrong';
  if (presigned) {
    const at = Date.parse(date.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z'));
    if (!(Date.now() < at + Number(url.searchParams.get('X-Amz-Expires')) * 1000)) return 'the URL has expired';
  }
  const [accessKey, ...scope] = credential.split('/');
  if (accessKey !== ACCESS_KEY) return 'the access key is not known';
  const query = url.search.slice(1).split('&').filter((p) => p && !p.startsWith('X-Amz-Signature='))
    .map((p) => (p.includes('=') ? p : `${p}=`)).sort().join('&');
  const headers = signedHeaders.split(';').map((name) => `${name}:${String(req.headers[name]).trim()}\n`).join('');
  const canonical = [req.method, url.pathname, query, headers, signedHeaders, payload].join('\n');
  const key = scope.reduce<string | Buffer>((k, part) => hmac(k, part), `AWS4${SECRET_KEY}`);
  const expected = hmac(key, ['AWS4-HMAC-SHA256', date, scope.join('/'), sha256(canonical)].join('\n')).toString('hex');
  return expected === (presigned ?? auth![3]) ? null : 'the signature is wrong';
}

/** Start it. `env` holds the variables that point the app to it. */
export async function startS3(): Promise<{ env: Record<string, string>; stop: () => Promise<void> }> {
  const objects = new Map<string, Buffer>();
  const uploads = new Map<string, Map<number, Buffer>>();

  const answer = (req: IncomingMessage, url: URL, body: Buffer, res: ServerResponse): void => {
    const fail = (status: number, code: string) => { res.writeHead(status).end(`<Error><Code>${code}</Code></Error>`); };
    const refused = refusal(req, url, body);
    if (refused) return fail(403, refused);
    const key = url.pathname;
    const uploadId = url.searchParams.get('uploadId');
    const parts = uploadId ? uploads.get(uploadId) : undefined;
    if (uploadId && !parts) return fail(404, 'NoSuchUpload');

    if (req.method === 'POST' && url.searchParams.has('uploads')) {
      const id = randomUUID();
      uploads.set(id, new Map());
      res.end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    } else if (req.method === 'POST' && parts) {
      const joined: Buffer[] = [];
      for (const [, number, tag] of body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>(.*?)<\/ETag>/g)) {
        const part = parts.get(Number(number));
        if (!part || tag.replace(/&quot;/g, '"') !== etagOf(part)) return fail(400, 'InvalidPart');
        joined.push(part);
      }
      if (!joined.length) return fail(400, 'MalformedXML');
      objects.set(key, Buffer.concat(joined));
      uploads.delete(uploadId!);
      res.end('<CompleteMultipartUploadResult></CompleteMultipartUploadResult>');
    } else if (req.method === 'PUT') {
      if (parts) parts.set(Number(url.searchParams.get('partNumber')), body);
      else objects.set(key, body);
      res.writeHead(200, { etag: etagOf(body) }).end();
    } else if (req.method === 'DELETE') {
      if (uploadId) uploads.delete(uploadId);
      else objects.delete(key);
      res.writeHead(204).end();
    } else {
      const object = objects.get(key);
      if (!object) return fail(404, 'NoSuchKey');
      res.writeHead(200, { 'content-length': object.length }).end(req.method === 'HEAD' ? undefined : object);
    }
  };

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    answer(req, new URL(req.url!, `http://${req.headers.host}`), Buffer.concat(chunks), res);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return {
    env: {
      RAW_ARCHIVE_S3_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      RAW_ARCHIVE_S3_BUCKET: BUCKET,
      RAW_ARCHIVE_S3_REGION: REGION,
      RAW_ARCHIVE_S3_ACCESS_KEY_ID: ACCESS_KEY,
      RAW_ARCHIVE_S3_SECRET_ACCESS_KEY: SECRET_KEY,
    },
    stop: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections(); }),
  };
}
