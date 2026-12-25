/** Drop the oldest (first inserted) entry of a Map or Set; an empty one is left as is. */
export function deleteOldest<K>(collection: {
  keys(): IterableIterator<K>;
  delete(key: K): boolean;
}): void {
  const oldest = collection.keys().next();
  if (!oldest.done) collection.delete(oldest.value);
}

/** Set `key` as the newest entry of a Map kept to `max` entries, dropping only the oldest. */
export function boundedSet<K, V>(
  map: Map<K, V>,
  max: number,
  key: K,
  value: V
): void {
  map.delete(key);
  while (map.size >= max) deleteOldest(map);
  map.set(key, value);
}

/** Values bound in one statement at a time, well under SQLite's limit on them. */
const BATCH = 400;

/** The values in batches small enough to bind in one database statement each. */
export function batches<T>(values: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < values.length; start += BATCH)
    out.push(values.slice(start, start + BATCH));
  return out;
}
