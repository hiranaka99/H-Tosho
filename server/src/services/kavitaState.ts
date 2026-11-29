import { eq, inArray, ne, type Table } from "drizzle-orm";
import { getDb, schema } from "../db/index.js";
import { isTableRow } from "../db/tableInfo.js";
import { parseJsonRecord } from "../contracts/guards.js";

let lastRawUrl: string | undefined;
let lastKey = "";

export function kavitaConnectionKey(baseUrl: string): string {
  if (baseUrl === lastRawUrl) return lastKey;
  const value = baseUrl.trim();
  let key: string;
  try {
    key = new URL(value).href.replace(/\/+$/, "");
  } catch {
    key = value.replace(/\/+$/, "");
  }
  lastRawUrl = baseUrl;
  lastKey = key;
  return key;
}

interface ConnectionState {
  matches: (typeof schema.seriesMatches.$inferInsert)[];
  history: (typeof schema.syncHistory.$inferInsert)[];
  overrides: (typeof schema.libraryOverrides.$inferInsert)[];
  jobs: (typeof schema.jobs.$inferInsert)[];
  logs: (typeof schema.jobLogs.$inferInsert)[];
}

/** The rows of one table in a saved state; a missing list or a row that does not fit throws. */
function storedRows<T extends Table>(
  table: T,
  value: unknown
): T["$inferInsert"][] {
  if (!Array.isArray(value))
    throw new Error("Saved Kavita server state is malformed");
  const rows: T["$inferInsert"][] = [];
  for (const row of value as unknown[]) {
    if (!isTableRow(table, row))
      throw new Error("Saved Kavita server state is malformed");
    rows.push(row);
  }
  return rows;
}

/** A server's saved state. It is restored inside the switch transaction, so a malformed one fails the switch. */
function parseConnectionState(json: string): ConnectionState {
  const value = parseJsonRecord(json);
  if (!value) throw new Error("Saved Kavita server state is malformed");
  return {
    matches: storedRows(schema.seriesMatches, value.matches),
    history: storedRows(schema.syncHistory, value.history),
    overrides: storedRows(schema.libraryOverrides, value.overrides),
    jobs: storedRows(schema.jobs, value.jobs),
    logs: storedRows(schema.jobLogs, value.logs),
  };
}

const key = (url: string) => `kavita-state:${url}`;

const insertChunks = <T extends Record<string, unknown>>(
  rows: T[],
  runBatch: (batch: T[]) => void
) => {
  for (let i = 0; i < rows.length; i += 200) runBatch(rows.slice(i, i + 200));
};

/** Preserve each server's local identities and history without mixing numeric IDs. */
export function switchKavitaState(
  previousUrl: string,
  nextUrl: string
): boolean {
  const previous = kavitaConnectionKey(previousUrl),
    next = kavitaConnectionKey(nextUrl);
  if (previous === next) return false;
  const db = getDb();
  const stored = db
    .select()
    .from(schema.keyValueStore)
    .where(eq(schema.keyValueStore.key, key(next)))
    .get();
  const restored = stored ? parseConnectionState(stored.valueJson) : undefined;
  // The first configured server inherits legacy data already in this installation.
  if (!previous && !restored) return false;
  const scopedJobs = db
    .select()
    .from(schema.jobs)
    .where(ne(schema.jobs.type, "check-watched-searches"))
    .all();
  // A subquery instead of an id list: thousands of jobs would exceed SQLite's
  // bound-variable limit. Callers run this inside one transaction.
  const scopedJobIds = db
    .select({ id: schema.jobs.id })
    .from(schema.jobs)
    .where(ne(schema.jobs.type, "check-watched-searches"));
  if (previous) {
    const state: ConnectionState = {
      matches: db.select().from(schema.seriesMatches).all(),
      history: db.select().from(schema.syncHistory).all(),
      overrides: db.select().from(schema.libraryOverrides).all(),
      jobs: scopedJobs,
      logs: scopedJobs.length
        ? db
            .select()
            .from(schema.jobLogs)
            .where(inArray(schema.jobLogs.jobId, scopedJobIds))
            .all()
        : [],
    };
    const valueJson = JSON.stringify(state);
    db.insert(schema.keyValueStore)
      .values({ key: key(previous), valueJson })
      .onConflictDoUpdate({
        target: schema.keyValueStore.key,
        set: { valueJson },
      })
      .run();
  }
  db.delete(schema.seriesMatches).run();
  db.delete(schema.syncHistory).run();
  db.delete(schema.libraryOverrides).run();
  if (scopedJobs.length)
    db.delete(schema.jobLogs)
      .where(inArray(schema.jobLogs.jobId, scopedJobIds))
      .run();
  db.delete(schema.jobs)
    .where(ne(schema.jobs.type, "check-watched-searches"))
    .run();
  if (restored) {
    insertChunks(restored.matches, (batch) =>
      db.insert(schema.seriesMatches).values(batch).run()
    );
    insertChunks(restored.history, (batch) =>
      db.insert(schema.syncHistory).values(batch).run()
    );
    insertChunks(restored.overrides, (batch) =>
      db.insert(schema.libraryOverrides).values(batch).run()
    );
    insertChunks(restored.jobs, (batch) =>
      db.insert(schema.jobs).values(batch).run()
    );
    insertChunks(restored.logs, (batch) =>
      db.insert(schema.jobLogs).values(batch).run()
    );
  }
  return true;
}
