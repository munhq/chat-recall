/**
 * The worker job that merges the new entries of the search indexes (issue #62), so a sync does not. Before it merges, it
 * moves the word lists of one page of older chunks into their rows (issue #95), until each workspace is done.
 */
import { mergePendingSearchEntries, moveWordLists, type PendingMerge } from '@chat-recall/engine/core/store/pg-pool.js';
import type { Leases } from '../data/shared-counters.js';
import { holdPass } from './sweep-lease.js';
import { createLogger } from '@chat-recall/engine/core/logger.js';

const log = createLogger('search-index-merge');

/** One pass over the search indexes. It gives no entry when another worker holds the pass, or when the store is a local file. */
export async function mergeSearchIndexes(leases?: Leases): Promise<PendingMerge[]> {
  const url = process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;
  if (!url) return [];
  return await holdPass('search-index-merge', async () => {
    // A fault of the move must not stop the merge, which each sync needs.
    await moveWordLists(url).catch((err: unknown) => log.error({ err }, 'the move of the word lists failed'));
    return mergePendingSearchEntries(url);
  }, leases) ?? [];
}
