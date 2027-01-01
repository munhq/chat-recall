/**
 * Bounded listItems — the one way server routes bulk-read store rows.
 *
 * Several endpoints used to call `store.listItems(type, 10_000..100_000, 0)`
 * with no sign that rows were missing. This helper enforces a hard cap and
 * warns once when the cap truncates the scan, so "analytics silently missing
 * sessions" is visible in the logs.
 *
 * One query reads the rows and one row more, which tells whether rows remain.
 * Pages of 1000 rows with an OFFSET read the rows of every page before them
 * again: 10,000 rows took 11 queries, 171 ms and 82,753 blocks.
 */
import { createLogger } from '@chat-recall/engine/core/logger.js';
import type { ItemHeadRow, StorageDriver } from '@chat-recall/engine/core/store/driver.js';
import type { SourceType, MemoryMetadataRow } from '../imports.js';

const log = createLogger('paged-items');

/** Minimal structural view of the store — keeps the helper testable and
 *  independent of which StorageDriver backs `createStore()`. */
export interface ListItemsStore {
  listItems(
    sourceType: SourceType,
    limit?: number,
    offset?: number,
    sinceMs?: number,
  ): Promise<MemoryMetadataRow[]> | MemoryMetadataRow[];
}

export interface ListItemsPagedOpts {
  /** Hard upper bound on total rows returned. */
  cap: number;
  /** Only the rows with an mtime at or after this time (epoch ms). */
  sinceMs?: number;
  /** Label used in the truncation warning (e.g. 'analytics'). */
  context?: string;
}

/**
 * The newest `cap` rows of a type. listItems orders by mtime DESC, so a
 * truncated scan keeps the newest rows — the right bias for every current
 * caller (analytics, matrix). Logs a single warn per call when the cap
 * truncated the result.
 */
export async function listItemsPaged(
  store: ListItemsStore,
  type: SourceType,
  { cap, context, sinceMs }: ListItemsPagedOpts,
): Promise<MemoryMetadataRow[]> {
  return atCap(await store.listItems(type, cap + 1, 0, sinceMs), type, cap, context);
}

/** `listItemsPaged` for a caller that needs the name, the tool and the device of each item of some toolkit types. */
export async function listItemHeadsPaged(
  store: Pick<StorageDriver, 'listItemHeads'>,
  types: readonly SourceType[],
  { cap, context }: Omit<ListItemsPagedOpts, 'sinceMs'>,
): Promise<ItemHeadRow[]> {
  return atCap(await store.listItemHeads(types, cap + 1), types.join(','), cap, context);
}

function atCap<T>(rows: T[], type: string, cap: number, context?: string): T[] {
  if (rows.length <= cap) return rows;
  log.warn(
    { type, cap, context: context ?? null },
    'listItems scan truncated at cap — results are incomplete for this tenant',
  );
  return rows.slice(0, cap);
}
