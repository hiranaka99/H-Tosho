import { eq, sql } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { getDb, schema } from "../db/index.js";
import { isRecord, parseJsonRecord } from "../contracts/guards.js";
import {
  stashKavitaState,
  deleteConnectionState,
  restoreConnectionState,
  saveConnectionState,
  savedConnectionState,
} from "./kavitaState.js";
import { kavitaConnectionKey } from "../kavita/connectionKey.js";

/** Every table whose rows belong to one Kavita server address. */
const CONNECTION_TABLES = Object.values(schema)
  .map((table) => getTableConfig(table))
  .filter(({ columns }) =>
    columns.some(({ name }) => name === "connection_key")
  )
  .map(({ name }) => name);

type JobRecord = Pick<
  typeof schema.jobs.$inferInsert,
  "payloadJson" | "stateJson"
>;

/** A Task's command and merge evidence name the address they were made for. */
function readdressJob<T extends JobRecord>(
  job: T,
  from: string,
  to: string
): T {
  const payload = parseJsonRecord(job.payloadJson);
  const state = parseJsonRecord(job.stateJson);
  const protection = state?.mergeProtection;
  return {
    ...job,
    ...(payload?.connectionKey === from
      ? { payloadJson: JSON.stringify({ ...payload, connectionKey: to }) }
      : {}),
    ...(isRecord(protection) && protection.connectionKey === from
      ? {
          stateJson: JSON.stringify({
            ...state,
            mergeProtection: { ...protection, connectionKey: to },
          }),
        }
      : {}),
  };
}

/** Give one address's rows to another, replacing the rows they conflict with. */
function readdressRows(from: string, to: string): void {
  for (const table of CONNECTION_TABLES)
    getDb().run(
      sql`UPDATE OR REPLACE ${sql.identifier(table)} SET connection_key = ${to} WHERE connection_key = ${from}`
    );
}

/** Keep the current answer for what one row alone cannot decide, before its rows replace the saved ones. */
function combineWithSaved(current: string, saved: string): void {
  const db = getDb();
  // Every field protected at either address stays protected. The new revision
  // sends an editor opened before the move back to reload.
  db.run(sql`
    UPDATE series_field_policies SET
      locked_fields_json = (
        SELECT json_group_array(DISTINCT field.value)
        FROM series_field_policies AS policy, json_each(policy.locked_fields_json) AS field
        WHERE policy.series_id = series_field_policies.series_id
          AND policy.connection_key IN (${current}, ${saved})),
      revision = 1 + (
        SELECT MAX(policy.revision) FROM series_field_policies AS policy
        WHERE policy.series_id = series_field_policies.series_id
          AND policy.connection_key IN (${current}, ${saved})),
      updated_at = ${new Date().toISOString()}
    WHERE connection_key = ${current} AND series_id IN (
      SELECT series_id FROM series_field_policies WHERE connection_key = ${saved})`);
  // A library's baseline is one record spread over many rows.
  db.run(sql`
    DELETE FROM library_baseline_series
    WHERE connection_key = ${saved} AND library_id IN (
      SELECT library_id FROM library_baselines WHERE connection_key = ${current})`);
}

/** A displaced installation keeps its own namespace until it returns, even
 * at another URL. Move both the snapshot and every address-scoped table. */
function relocateSaved(from: string, to: string) {
  const saved = savedConnectionState(from);
  if (!saved) return;
  if (savedConnectionState(to))
    throw new Error("Conflicting saved Kavita installations");
  readdressRows(from, to);
  saveConnectionState(to, {
    ...saved,
    jobs: saved.jobs.map((job) => readdressJob(job, from, to)),
  });
  deleteConnectionState(from);
}

function prepareDestination(to: string, installId?: string) {
  const saved = savedConnectionState(to);
  if (!installId) return saved;
  if (saved?.installId && saved.installId !== installId)
    relocateSaved(to, `displaced:${saved.installId}`);
  if (!savedConnectionState(to)) relocateSaved(`displaced:${installId}`, to);
  return savedConnectionState(to);
}

export function switchKavitaState(
  previous: { baseUrl: string; installId?: string },
  next: { baseUrl: string; installId?: string }
) {
  const from = kavitaConnectionKey(previous.baseUrl);
  const to = kavitaConnectionKey(next.baseUrl);
  if (
    from === to &&
    (!previous.installId ||
      !next.installId ||
      previous.installId === next.installId)
  )
    return undefined;
  // The first configured server inherits legacy data.
  if (from) stashKavitaState(previous);
  const saved = prepareDestination(to, next.installId);
  if (saved) {
    if (!from) stashKavitaState(previous);
    restoreConnectionState(saved);
  }
  return saved?.installId;
}

/** Move the live installation, merging only compatible destination rows. */
export function moveKavitaServer(
  from: string,
  to: string,
  installId?: string
): void {
  const db = getDb();
  const saved = prepareDestination(to, installId);
  combineWithSaved(from, to);
  readdressRows(from, to);
  for (const job of db
    .select({
      id: schema.jobs.id,
      payloadJson: schema.jobs.payloadJson,
      stateJson: schema.jobs.stateJson,
    })
    .from(schema.jobs)
    .all()) {
    const { payloadJson, stateJson } = readdressJob(job, from, to);
    if (payloadJson !== job.payloadJson || stateJson !== job.stateJson)
      db.update(schema.jobs)
        .set({ payloadJson, stateJson })
        .where(eq(schema.jobs.id, job.id))
        .run();
  }
  deleteConnectionState(to);
  // Left from an earlier switch; the live tables hold what followed it.
  deleteConnectionState(from);
  if (saved) restoreConnectionState(saved);
}
