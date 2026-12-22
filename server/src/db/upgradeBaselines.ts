import type Database from "better-sqlite3";
import {
  isPositiveId,
  isRecord,
  parseJsonRecord,
  rowOf,
  rowsOf,
} from "../contracts/guards.js";
import { kavitaConnectionKey } from "../kavita/connectionKey.js";

/**
 * The `library_id` of a `library_baselines` row that is not a library: it marks
 * a server where a scan of all libraries completed before baselines existed,
 * and `recorded_at` is when the last one finished. Kavita's own ids start at 1.
 */
export const SCANNED_BEFORE_BASELINES = 0;

const SAVED_STATE = "kavita-state:";

interface CompletedScan {
  payloadJson: string | null;
  stateJson: string | null;
  finishedAt: string;
}

/**
 * Keep automatic matching going where a completed `scan-new` Task already ran,
 * for the current Kavita server and every saved one. A scan of one library
 * names it, so it gets an empty baseline. A scan of all libraries does not name
 * them, so the server is marked with when its last one finished and the next
 * scan works out which libraries it covered.
 */
export function seedUpgradeBaselines(sqlite: Database.Database): void {
  const record = sqlite.prepare(`INSERT INTO library_baselines
    (connection_key, library_id, recorded_at) VALUES (?, ?, ?)
    ON CONFLICT(connection_key, library_id) DO UPDATE
    SET recorded_at = MAX(recorded_at, excluded.recorded_at)`);
  const seed = (connectionKey: string, scans: CompletedScan[]) => {
    for (const { payloadJson, stateJson, finishedAt } of scans) {
      // SQLite's own timestamps are UTC without saying so.
      const finished = Date.parse(
        finishedAt.includes("T")
          ? finishedAt
          : `${finishedAt.replace(" ", "T")}Z`
      );
      const payload = parseJsonRecord(payloadJson);
      if (Number.isNaN(finished) || !payload) continue;
      // rememberLibraries persisted the only library even on a global
      // scan of an empty server. Older Tasks kept context in the command.
      const state = parseJsonRecord(stateJson);
      const libraryId = [
        payload.libraryId,
        isRecord(state?.context) && state.context.libraryId,
        isRecord(payload.context) && payload.context.libraryId,
      ].find(isPositiveId);
      record.run(
        connectionKey,
        libraryId ?? SCANNED_BEFORE_BASELINES,
        new Date(finished).toISOString()
      );
    }
  };

  const connection = rowOf(
    sqlite
      .prepare("SELECT value_json FROM key_value_store WHERE key = 'kavita'")
      .get(),
    { value_json: "string | null" }
  );
  const baseUrl = parseJsonRecord(connection?.value_json)?.baseUrl;
  if (typeof baseUrl === "string" && baseUrl.trim())
    seed(
      kavitaConnectionKey(baseUrl),
      rowsOf(
        sqlite
          .prepare(
            `SELECT payload_json AS payloadJson,state_json AS stateJson, finished_at AS finishedAt FROM jobs
             WHERE type = 'scan-new' AND status = 'completed' AND finished_at IS NOT NULL`
          )
          .all(),
        {
          payloadJson: "string | null",
          stateJson: "string | null",
          finishedAt: "string",
        }
      )
    );

  // Servers H-Tosho was connected to before keep their Tasks in a saved state.
  for (const row of rowsOf(
    sqlite
      .prepare(
        "SELECT key, value_json FROM key_value_store WHERE key LIKE 'kavita-state:%'"
      )
      .all(),
    { key: "string", value_json: "string | null" }
  )) {
    const jobs = parseJsonRecord(row.value_json)?.jobs;
    if (!Array.isArray(jobs)) continue;
    seed(
      row.key.slice(SAVED_STATE.length),
      jobs.flatMap((job: unknown) =>
        isRecord(job) &&
        job.type === "scan-new" &&
        job.status === "completed" &&
        typeof job.payloadJson === "string" &&
        typeof job.finishedAt === "string"
          ? [
              {
                payloadJson: job.payloadJson,
                stateJson:
                  typeof job.stateJson === "string" ? job.stateJson : null,
                finishedAt: job.finishedAt,
              },
            ]
          : []
      )
    );
  }
}
