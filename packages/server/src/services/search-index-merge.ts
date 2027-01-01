/**
 * The worker job that merges the new entries of the search indexes (issue #62), so a sync does not. Before it merges, it
 * moves the columns of one page of older chunks into their rows (issue #95), until each workspace is done.
 */
import { mergePendingSearchEntries, moveChunkRows, type PendingMerge } from '@chat-recall/engine/core/store/pg-pool.js';
import type { Leases } from '../data/shared-counters.js';
import { holdPass } from './sweep-lease.js';
import { createLogger } from '@chat-recall/engine/core/logger.js';

const log = createLogger('search-index-merge');

/** One pass over the search indexes. It gives no entry when another worker holds the pass, or when the store is a local file. */
export async function mergeSearchIndexes(leases?: Leases): Promise<PendingMerge[]> {
  const url = process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;
  if (!url) return [];
  return await holdPass('search-index-merge', () => moveAndMerge(() => moveChunkRows(url), () => mergePendingSearchEntries(url)), leases) ?? [];
}

/** The pages that one pass moves, and the time after which it starts no other page. */
const PAGES = 4;
const MOVE_MS = 15_000;

/**
 * Move up to four pages of rows, with a merge after each page, so the lists of the indexes stay short while the rows move
 * and no sync has to merge them. Without a page to move, it merges one time. It gives the sum of the merged pages.
 */
export async function moveAndMerge(move: () => Promise<{ looked: number; moved: number } | null>, merge: () => Promise<PendingMerge[]>, now: () => number = Date.now): Promise<PendingMerge[]> {
  const began = now();
  const sum = { pages: 0, looked: 0, moved: 0 };
  const merged = new Map<string, number>();
  let more = true;
  do {
    // A fault of the move must not stop the merge, which each sync needs.
    const page = await move().catch((err: unknown) => {
      log.error({ err }, 'the move of the chunk rows failed');
      return null;
    });
    if (page) {
      sum.pages++;
      sum.looked += page.looked;
      sum.moved += page.moved;
    }
    for (const { index, pages } of await merge()) merged.set(index, (merged.get(index) ?? 0) + pages);
    more = page !== null && sum.pages < PAGES && now() - began < MOVE_MS;
  } while (more);
  if (sum.pages) log.info({ ...sum, ms: now() - began }, 'the worker moved the columns of older chunks into their rows');
  return [...merged].map(([index, pages]) => ({ index, pages }));
}
