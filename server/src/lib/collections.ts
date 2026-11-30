/** Drop the oldest (first inserted) entry of a Map or Set; an empty one is left as is. */
export function deleteOldest<K>(collection: {
  keys(): IterableIterator<K>;
  delete(key: K): boolean;
}): void {
  const oldest = collection.keys().next();
  if (!oldest.done) collection.delete(oldest.value);
}
