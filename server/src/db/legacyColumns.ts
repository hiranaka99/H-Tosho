import type Database from "better-sqlite3";
import { isRecord, parseJson, rowOf, rowsOf } from "../contracts/guards.js";
import { addColumnIfMissing, tableColumns } from "./tableInfo.js";

/** Columns added since the first release, before migrations were numbered. */
const ADDED_COLUMNS: [table: string, column: string, definition: string][] = [
  ["download_queue", "bytes_current", "INTEGER NOT NULL DEFAULT 0"],
  ["download_queue", "bytes_total", "INTEGER NOT NULL DEFAULT 0"],
  ["download_queue", "merge_folder", "TEXT"],
  ["download_queue", "chapter_number", "INTEGER"],
  ["download_queue", "merge_job_id", "INTEGER"],
  ["download_queue", "priority", "INTEGER NOT NULL DEFAULT 0"],
  ["watched_searches", "last_results_json", "TEXT"],
  ["watched_searches", "last_new_count", "INTEGER"],
  ["watched_searches", "last_finds_at", "TEXT"],
  ["watched_searches", "last_attempted_at", "TEXT"],
  ["watched_searches", "last_error", "TEXT"],
  ["watched_search_new", "page_count", "INTEGER"],
  ["watched_search_new", "artists_json", "TEXT NOT NULL DEFAULT '[]'"],
  ["watched_search_new", "language", "TEXT"],
  ["watched_search_new", "reviewed_at", "TEXT"],
];

/** Bring the tables of a database from before migrations were numbered up to version 1. */
export function migrateLegacyColumns(sqlite: Database.Database): void {
  for (const column of ADDED_COLUMNS) addColumnIfMissing(sqlite, ...column);
  const matches = tableColumns(sqlite, "series_matches");
  if (matches.has("aligned"))
    sqlite.exec("ALTER TABLE series_matches DROP COLUMN aligned");
  if (!matches.has("confirmed")) {
    sqlite.exec(
      "ALTER TABLE series_matches ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 0"
    );
    recoverLegacyConfirmations(sqlite);
  }
  // Precise serve times, so a same-day fallback can choose the least recent picks.
  if (!tableColumns(sqlite, "recommendation_history").has("served_at")) {
    sqlite.exec(
      "ALTER TABLE recommendation_history ADD COLUMN served_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z'"
    );
    sqlite.exec(
      "UPDATE recommendation_history SET served_at = served_date || 'T00:00:00.000Z'"
    );
  }
}

function recoverLegacyConfirmations(sqlite: Database.Database): void {
  // Recover explicit approvals from retained apply jobs. History alone is
  // ambiguous: automatic re-syncs also use the "updated" action. Require the
  // exact candidate and the current row's sync timestamp within that job.
  const jobs = rowsOf(
    sqlite
      .prepare(
        "SELECT payload_json, result_json, started_at, finished_at FROM jobs WHERE type = 'apply-series' AND status = 'completed'"
      )
      .all(),
    {
      payload_json: "string",
      result_json: "string | null",
      started_at: "string | null",
      finished_at: "string | null",
    }
  );
  const findMatch = sqlite.prepare(
    "SELECT provider_id, provider_series_id, last_synced_at FROM series_matches WHERE kavita_series_id = ? AND status = ?"
  );
  const confirm = sqlite.prepare(
    "UPDATE series_matches SET confirmed = 1 WHERE kavita_series_id = ?"
  );
  sqlite.transaction(() => {
    for (const job of jobs) {
      try {
        const payload = parseJson(job.payload_json);
        const result = parseJson(job.result_json ?? "{}");
        if (
          !isRecord(payload) ||
          typeof payload.providerId !== "string" ||
          !payload.providerId ||
          typeof payload.providerSeriesId !== "string" ||
          !payload.providerSeriesId ||
          !isRecord(result) ||
          result.matched !== 1 ||
          result.failed !== 0
        )
          continue;
        const seriesId =
          typeof payload.seriesId === "number" ||
          typeof payload.seriesId === "string"
            ? payload.seriesId
            : null;
        if (seriesId === null) continue;
        const row = rowOf(findMatch.get(seriesId, "matched"), {
          provider_id: "string",
          provider_series_id: "string",
          last_synced_at: "string | null",
        });
        if (
          !row ||
          row.provider_id !== payload.providerId ||
          row.provider_series_id !== payload.providerSeriesId
        )
          continue;
        const syncedAt = Date.parse(row.last_synced_at ?? "");
        if (
          syncedAt >= Date.parse(job.started_at ?? "") &&
          syncedAt <= Date.parse(job.finished_at ?? "")
        )
          confirm.run(seriesId);
      } catch {
        // Malformed legacy job records cannot establish an approval.
      }
    }
  })();
}
