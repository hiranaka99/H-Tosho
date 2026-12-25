import { eq } from "drizzle-orm";
import { getDb, schema } from "./index.js";

const store = schema.keyValueStore;

/** The JSON text stored under a key of `key_value_store`. */
export const readStoredValue = (key: string): string | undefined =>
  getDb().select().from(store).where(eq(store.key, key)).get()?.valueJson;

export function writeStoredValue(key: string, valueJson: string): void {
  getDb()
    .insert(store)
    .values({ key, valueJson })
    .onConflictDoUpdate({ target: store.key, set: { valueJson } })
    .run();
}

export function deleteStoredValue(key: string): void {
  getDb().delete(store).where(eq(store.key, key)).run();
}
