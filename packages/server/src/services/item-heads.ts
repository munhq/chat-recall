/**
 * The worker job that writes the heads of the toolkit items that have none (issue #119), so the matrix reads no text.
 */
import { fillItemHeads } from '@chat-recall/engine/core/store/item-head.js';
import { openPgPool } from '@chat-recall/engine/core/store/pg-pool.js';
import type { Leases } from '../data/shared-counters.js';
import { holdPass } from './sweep-lease.js';

/** One pass over the toolkit items. It gives 0 when another worker holds the pass, or when the store is a local file. */
export async function fillToolkitHeads(leases?: Leases, signal?: AbortSignal): Promise<number> {
  const url = process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;
  if (!url) return 0;
  return await holdPass('item-heads', async () => fillItemHeads(await openPgPool(url), signal), leases) ?? 0;
}
