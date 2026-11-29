import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-jobs-dismiss-migration-")
);
process.env.HTOSHO_DATA_DIR = dataDir;

// An installation from before Tasks could be dismissed: schema version 22,
// with flagged Tasks already in history.
const legacy = new Database(path.join(dataDir, "htosho.db"));
migrateSchema(legacy);
legacy.exec(
  "ALTER TABLE jobs DROP COLUMN dismissed_at; DELETE FROM schema_migrations WHERE version >= 23"
);
const insert = legacy.prepare(
  "INSERT INTO jobs (type, status, result_json, error_message, finished_at) VALUES ('scan-new', ?, ?, ?, '2026-11-01T09:00:00.000Z')"
);
const warningId = Number(
  insert.run("completed", JSON.stringify({ warnings: 4 }), null).lastInsertRowid
);
const failedId = Number(
  insert.run("failed", null, "Interrupted by server restart").lastInsertRowid
);
legacy.close();

// Dynamic imports are required here: the DB module snapshots HTOSHO_DATA_DIR at module load.
const { initDb } = await import("../src/db/index.js");
const { api } = await import("../src/routes/api.js");
initDb();

test("upgrading keeps existing flagged tasks undismissed until the user dismisses them", async () => {
  const jobs = (await (await api.request("/jobs")).json()) as {
    id: number;
    dismissedAt: string | null;
  }[];
  assert.deepEqual(
    jobs.map(({ id, dismissedAt }) => ({ id, dismissedAt })),
    [
      { id: failedId, dismissedAt: null },
      { id: warningId, dismissedAt: null },
    ]
  );
  const response = await api.request(`/jobs/${warningId}/dismiss`, {
    method: "POST",
  });
  assert.equal(response.status, 200);
  const { dismissedAt } = (await response.json()) as { dismissedAt: string };
  const detail = (await (await api.request(`/jobs/${warningId}`)).json()) as {
    job: { dismissedAt: string | null };
  };
  assert.equal(detail.job.dismissedAt, dismissedAt);
});
