/** The items of a list by a key, in the order of the list. */
export function groupOf<T, K>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = out.get(key);
    if (group) group.push(item); else out.set(key, [item]);
  }
  return out;
}

/** How many items of a list have each key. */
export function countOf<T, K>(items: readonly T[], keyOf: (item: T) => K): Map<K, number> {
  const out = new Map<K, number>();
  for (const item of items) out.set(keyOf(item), (out.get(keyOf(item)) ?? 0) + 1);
  return out;
}
