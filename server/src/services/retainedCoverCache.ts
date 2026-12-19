import { isDbInTransaction } from "../db/index.js";
import {
  topicRevision,
  trackTopic,
  type ModuleTopic,
} from "../db/revisions.js";

/** Reuse positive reads only until their backing rows can have changed. */
export function retainedCoverCache<T extends object>(
  topic: ModuleTopic,
  tables: string[],
  limit: number,
  {
    weight = () => 1,
    fresh = () => true,
  }: {
    weight?: (value: T) => number;
    fresh?: (value: T) => boolean;
  }
) {
  trackTopic(
    topic,
    tables.flatMap((table) =>
      (["INSERT", "UPDATE", "DELETE"] as const).map((event) => ({
        table,
        event,
      }))
    )
  );
  const entries = new Map<string, T>();
  let revision = topicRevision(topic),
    used = 0;
  return (key: string, load: () => T | null): T | null => {
    // A read inside a transaction must not outlive a rollback.
    if (isDbInTransaction()) return load();
    const current = topicRevision(topic);
    if (revision !== current) {
      entries.clear();
      used = 0;
      revision = current;
    }
    const cached = entries.get(key);
    if (cached) {
      entries.delete(key);
      used -= weight(cached);
    }
    const value = cached && fresh(cached) ? cached : load();
    if (!value) return null;
    entries.set(key, value);
    used += weight(value);
    while (used > limit || entries.size > 512) {
      const oldest = entries.entries().next();
      if (oldest.done) break;
      const [id, entry] = oldest.value;
      used -= weight(entry);
      entries.delete(id);
    }
    return value;
  };
}
