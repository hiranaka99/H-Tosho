import type Database from "better-sqlite3";
import { sql } from "drizzle-orm";
import { parseJson } from "../contracts/guards.js";
import { hasWarnings } from "../contracts/jobAttention.js";

// Keep the UPDATE predicate identical to the partial index, including literal
// statuses. SQLite cannot prove a parameterized status matches the index.
export const needsAttentionSql = sql`"dismissed_at" IS NULL AND
  ("status" = 'failed' OR ("status" = 'completed' AND "has_warnings" = 1))`;

export function registerWarningCheck(sqlite: Database.Database): void {
  sqlite.function("htosho_has_warnings", (json: unknown) =>
    Number(typeof json === "string" && hasWarnings(parseJson(json)))
  );
}

/** Classify the recorded result only when written, including imported history.
 * Temporary triggers keep the JS function out of the persistent schema. */
export function trackJobWarnings(sqlite: Database.Database): void {
  registerWarningCheck(sqlite);
  for (const [name, event] of [
    ["insert", "INSERT"],
    ["update", "UPDATE OF result_json"],
  ]) {
    sqlite.exec(`CREATE TEMP TRIGGER job_warnings_${name}
      AFTER ${event} ON main.jobs
      WHEN (NEW.result_json IS NOT NULL OR NEW.has_warnings = 1)
        AND NEW.has_warnings != htosho_has_warnings(NEW.result_json)
      BEGIN
        UPDATE jobs SET has_warnings = NOT NEW.has_warnings WHERE id = NEW.id;
      END`);
  }
}
