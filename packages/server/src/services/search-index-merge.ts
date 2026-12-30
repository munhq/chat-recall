/**
 * The worker job that merges the new entries of the search indexes (issue #62), so a sync does not.
 */
import { mergePendingSearchEntries, type PendingMerge } from '@chat-recall/engine/core/store/pg-pool.js';
import type { Leases } from '../data/shared-counters.js';
import { holdPass } from './sweep-lease.js';

/** One pass over the search indexes. It gives no entry when another worker holds the pass, or when the store is a local file. */
export async function mergeSearchIndexes(leases?: Leases): Promise<PendingMerge[]> {
  const url = process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;
  if (!url) return [];
  return await holdPass('search-index-merge', () => mergePendingSearchEntries(url), leases) ?? [];
}
