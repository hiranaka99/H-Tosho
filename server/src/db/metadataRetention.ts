import type Database from "better-sqlite3";

/** Independent of activity/job retention. Keep active work and the latest 20 revisions. */
export function pruneMetadataHistory(
  sqlite: Database.Database,
  now = Date.now()
): void {
  const nowIso = new Date(now).toISOString();
  const cutoff = new Date(now - 180 * 86_400_000).toISOString();
  const expiredQuery = `WITH ranked AS (
      SELECT id, finished_at,
        ROW_NUMBER() OVER (PARTITION BY connection_key, series_id ORDER BY sequence DESC) AS rn
      FROM metadata_operations
      WHERE status <> 'running'
    )
    SELECT old.id FROM ranked old
    WHERE old.rn > 20 AND old.finished_at < ?
      AND NOT EXISTS (SELECT 1 FROM metadata_restore_plans plan
        WHERE plan.status IN ('approved', 'running') AND (plan.source_operation_id = old.id OR plan.operation_id = old.id))
      AND NOT EXISTS (SELECT 1 FROM metadata_restore_previews preview
        WHERE preview.source_operation_id = old.id AND preview.consumed_at IS NULL AND preview.expires_at > ?)`;
  sqlite.transaction(() => {
    // expires_at is always written as ISO-8601 UTC (toISOString), which orders
    // lexically; a bare comparison lets idx_metadata_restore_preview_expiry serve it.
    sqlite
      .prepare("DELETE FROM metadata_restore_previews WHERE expires_at <= ?")
      .run(nowIso);
    const expiredIds = JSON.stringify(
      sqlite.prepare(expiredQuery).pluck().all(cutoff, nowIso)
    );
    for (const [table, column] of [
      ["metadata_operation_steps", "operation_id"],
      ["metadata_series_covers", "operation_id"],
      ["metadata_volume_covers", "operation_id"],
      ["metadata_operations", "id"],
    ])
      sqlite
        .prepare(
          `DELETE FROM ${table} WHERE ${column} IN (SELECT value FROM json_each(?))`
        )
        .run(expiredIds);
    // Retain the idempotency receipt, not duplicate XML after both journal sides
    // have aged out. Active plans remain fully pinned through queue/restart delays.
    sqlite
      .prepare(
        `UPDATE metadata_restore_plans AS plan
      SET expected_json = '{}', desired_json = '{}', archives_json = '[]', covers_json = '[]'
      WHERE plan.status NOT IN ('approved', 'running') AND plan.finished_at < ?
      AND (plan.expected_json <> '{}' OR plan.desired_json <> '{}' OR plan.archives_json <> '[]' OR plan.covers_json <> '[]')
      AND NOT EXISTS (SELECT 1 FROM metadata_operations operation
        WHERE operation.id = plan.source_operation_id OR operation.id = plan.operation_id)`
      )
      .run(cutoff);
  })();
}
