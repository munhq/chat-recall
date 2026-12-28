/**
 * The archives of a sync request go to object storage before the request.
 *
 * An archive in the request (`raw_b64`) passes through the server, which held it in
 * memory as base64 text, as bytes and as the parsed body. The server gives one URL for
 * each archive (packages/server/src/services/raw-key.ts), the bytes go straight to the
 * bucket, and the request names the key (`raw_key`).
 *
 * The archive stays in the request when the server has no object storage or is an older
 * version, and when this machine cannot reach the bucket.
 */
import { putPart } from './raw-archive-parts.js';

/** The uploads of one request that run at the same time. */
const PARALLEL = 4;
const KEYS_TIMEOUT_MS = 30_000;
const PUT_TIMEOUT_MS = 60_000;
/** How long a server that has no object storage, or whose bucket this machine cannot reach, is not asked again. */
const ASK_AGAIN_MS = 30 * 60 * 1000;

const askAgainAt = new Map<string, number>();
/** Test seam. */
export function _resetArchiveTargets(): void { askAgainAt.clear(); }

type Conversation = Record<string, unknown>;

/** Send the archive of each conversation to object storage, and put its key in the place of `raw_b64`. */
export async function sendArchivesFirst(serverUrl: string, token: string | undefined, conversations: Conversation[]): Promise<void> {
  const base = serverUrl.replace(/\/+$/, '');
  const withArchive = conversations.filter((c) => typeof c.raw_b64 === 'string' && c.raw_b64);
  if (withArchive.length === 0 || Date.now() < (askAgainAt.get(base) ?? 0)) return;
  const wait = (why: string) => {
    askAgainAt.set(base, Date.now() + ASK_AGAIN_MS);
    if (why) console.error(`[sync] the archives go in the request to ${base}: ${why}`);
  };

  const archives = withArchive.map((conv) => ({ conv, gz: Buffer.from(conv.raw_b64 as string, 'base64') }));
  let uploads: Array<{ raw_key: string; url: string }>;
  try {
    const res = await fetch(`${base}/api/sync/raw-upload/keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ archives: archives.map((a) => ({ session_id: a.conv.session_id, gz_size: a.gz.length })) }),
      signal: AbortSignal.timeout(KEYS_TIMEOUT_MS),
    });
    const body = await res.json().catch(() => null) as { uploads?: Array<{ raw_key: string; url: string }> } | null;
    if (res.status === 404 || res.status === 501) return wait('');
    // The sync request gets the same answer (no right, over the quota, busy), and it handles that.
    if (!res.ok) return;
    if (!Array.isArray(body?.uploads) || body.uploads.length !== archives.length) return wait('');
    uploads = body.uploads;
  } catch {
    return;   // the sync request reports a server that does not answer
  }

  let next = 0;
  let failure = '';
  const worker = async () => {
    while (next < archives.length && !failure) {
      const i = next++;
      const { conv, gz } = archives[i];
      try {
        await putPart(uploads[i].url, gz, { attempts: 2, timeoutMs: PUT_TIMEOUT_MS });
        conv.raw_key = uploads[i].raw_key;
        delete conv.raw_b64;
      } catch (err) {
        failure = `the upload to object storage failed (${err instanceof Error ? err.message : err})`;
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  if (failure) wait(failure);
}
