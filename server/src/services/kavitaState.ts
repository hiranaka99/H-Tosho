import { eq, inArray, ne, type Table } from "drizzle-orm";
import { getDb, schema } from "../db/index.js";
import { isTableRow } from "../db/tableInfo.js";
import { parseJsonRecord } from "../contracts/guards.js";
import { kavitaConnectionKey } from "../kavita/connectionKey.js";

export { kavitaConnectionKey };

export interface ConnectionState {
  /** The ID the server had reported; absent when it never did. */
  installId?: string;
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
    ...(typeof value.installId === "string"
      ? { installId: value.installId }
      : {}),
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

/** What was saved for the server at an address when H-Tosho last switched away from it. */
export function savedConnectionState(
  connectionKey: string
): ConnectionState | undefined {
  const stored = getDb()
    .select()
    .from(schema.keyValueStore)
    .where(eq(schema.keyValueStore.key, key(connectionKey)))
    .get();
  return stored ? parseConnectionState(stored.valueJson) : undefined;
}

export function saveConnectionState(
  connectionKey: string,
  state: ConnectionState
): void {
  const valueJson = JSON.stringify(state);
  getDb()
    .insert(schema.keyValueStore)
    .values({ key: key(connectionKey), valueJson })
    .onConflictDoUpdate({
      target: schema.keyValueStore.key,
      set: { valueJson },
    })
    .run();
}

export function deleteConnectionState(connectionKey: string): void {
  getDb()
    .delete(schema.keyValueStore)
    .where(eq(schema.keyValueStore.key, key(connectionKey)))
    .run();
}

/** Add saved rows to the live tables; a live row wins over a saved one for the same thing. */
export function restoreConnectionState(state: ConnectionState): void {
  const db = getDb();
  insertChunks(state.matches, (batch) =>
    db.insert(schema.seriesMatches).values(batch).onConflictDoNothing().run()
  );
  insertChunks(state.history, (batch) =>
    db.insert(schema.syncHistory).values(batch).onConflictDoNothing().run()
  );
  insertChunks(state.overrides, (batch) =>
    db.insert(schema.libraryOverrides).values(batch).onConflictDoNothing().run()
  );
  insertChunks(state.jobs, (batch) =>
    db.insert(schema.jobs).values(batch).onConflictDoNothing().run()
  );
  insertChunks(state.logs, (batch) =>
    db.insert(schema.jobLogs).values(batch).onConflictDoNothing().run()
  );
}

/** Preserve each server's local identities and history without mixing numeric IDs. */
export function switchKavitaState(
  previousServer: { baseUrl: string; installId?: string },
  nextUrl: string
): boolean {
  const previous = kavitaConnectionKey(previousServer.baseUrl),
    next = kavitaConnectionKey(nextUrl);
  if (previous === next) return false;
  const db = getDb();
  const restored = savedConnectionState(next);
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
    // An address that could not be reached this time keeps the ID it reported before.
    const installId =
      previousServer.installId ?? savedConnectionState(previous)?.installId;
    saveConnectionState(previous, {
      ...(installId === undefined ? {} : { installId }),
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
    });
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
  if (restored) restoreConnectionState(restored);
  return true;
}
