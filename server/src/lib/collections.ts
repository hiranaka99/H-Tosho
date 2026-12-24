/** Drop the oldest (first inserted) entry of a Map or Set; an empty one is left as is. */
export function deleteOldest<K>(collection: {
  keys(): IterableIterator<K>;
  delete(key: K): boolean;
}): void {
  const oldest = collection.keys().next();
  if (!oldest.done) collection.delete(oldest.value);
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
