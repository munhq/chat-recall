/** The stored bytes that one batch of a request holds in memory. */
export const BATCH_BYTES = 64 * 1024 * 1024;

/**
 * Split rows into batches of at most `maxBytes`, in their order. A row that is
 * larger than `maxBytes` gets a batch of its own.
 */
export function sizeBatches<T extends { size: number }>(rows: readonly T[], maxBytes = BATCH_BYTES): T[][] {
  const out: T[][] = [];
  let bytes = Infinity;
  for (const row of rows) {
    if (bytes + row.size > maxBytes) { out.push([]); bytes = 0; }
    out[out.length - 1].push(row);
    bytes += row.size;
  }
  return out;
}
