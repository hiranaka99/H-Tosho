import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
process.env.HTOSHO_DATA_DIR = mkdtempSync(
  path.join(tmpdir(), "htosho-connection-state-")
);
const { initDb, getDb, schema } = await import("../src/db/index.js");
const {
  setKavitaConnection,
  getKavitaConnection,
  setLibraryOverride,
  getLibraryOverride,
} = await import("../src/services/settings.js");
const { api } = await import("../src/routes/api.js");
const { jobQueue } = await import("../src/jobs/queue.js");
initDb();

test("server changes isolate and restore matches, approvals, history, overrides and retryable jobs", () => {
  const db = getDb();
  setKavitaConnection({ baseUrl: "https://a.test", apiKey: "key" });
  db.insert(schema.seriesMatches)
    .values({
      kavitaSeriesId: 7,
      status: "matched",
      confirmed: true,
      providerId: "mangadex",
      providerSeriesId: "original",
    })
    .run();
  db.insert(schema.syncHistory)
    .values({
      kavitaSeriesId: 7,
      seriesTitle: "Server A title",
      action: "matched",
      detailsJson: '{"coverUpdated":true}',
    })
    .run();
  assert.equal(
    jobQueue.contextForPayload({ seriesId: 7 })?.series[0].name,
    "Server A title"
  );
  setLibraryOverride({
    libraryId: 1,
    autoMatch: false,
    priority: ["mangadex"],
  });
  const jobId = Number(
    db
      .insert(schema.jobs)
      .values({
        type: "delete-series",
        payloadJson: '{"seriesId":7}',
        status: "failed",
      })
      .run().lastInsertRowid
  );
  db.insert(schema.jobLogs)
    .values({ jobId, level: "error", message: "Original job" })
    .run();
  const watchId = Number(
    db
      .insert(schema.jobs)
      .values({ type: "check-watched-searches", status: "completed" })
      .run().lastInsertRowid
  );
  setKavitaConnection({ baseUrl: "https://a.test/", apiKey: "rotated" });
  assert.equal(db.select().from(schema.seriesMatches).get()?.confirmed, true);
  setKavitaConnection({ baseUrl: "https://b.test", apiKey: "key" });
  assert.equal(db.select().from(schema.seriesMatches).all().length, 0);
  assert.equal(db.select().from(schema.syncHistory).all().length, 0);
  assert.equal(getLibraryOverride(1), null);
  assert.deepEqual(
    db
      .select()
      .from(schema.jobs)
      .all()
      .map((row) => row.id),
    [watchId]
  );
  assert.equal(db.select().from(schema.jobLogs).all().length, 0);
  db.insert(schema.seriesMatches)
    .values({ kavitaSeriesId: 7, status: "unmatched", confirmed: false })
    .run();
  db.insert(schema.syncHistory)
    .values({
      kavitaSeriesId: 7,
      seriesTitle: "Server B title",
      action: "failed",
    })
    .run();
  assert.equal(
    jobQueue.contextForPayload({ seriesId: 7 })?.series[0].name,
    "Server B title"
  );
  setKavitaConnection({ baseUrl: "https://a.test", apiKey: "rotated" });
  assert.equal(
    db.select().from(schema.seriesMatches).get()?.providerSeriesId,
    "original"
  );
  assert.equal(db.select().from(schema.seriesMatches).get()?.confirmed, true);
  assert.equal(db.select().from(schema.syncHistory).all().length, 1);
  assert.equal(getLibraryOverride(1)?.autoMatch, false);
  assert.equal(
    jobQueue.contextForPayload({ seriesId: 7 })?.series[0].name,
    "Server A title"
  );
  assert.equal(db.select().from(schema.jobLogs).get()?.jobId, jobId);
  setKavitaConnection({ baseUrl: "https://b.test", apiKey: "key" });
  assert.equal(db.select().from(schema.seriesMatches).get()?.confirmed, false);
});

test("server changes keep each server's task dismissals, and older snapshots restore undismissed", async () => {
  const db = getDb();
  setKavitaConnection({ baseUrl: "https://c.test", apiKey: "key" });
  const failedId = Number(
    db
      .insert(schema.jobs)
      .values({ type: "scan-new", status: "failed", errorMessage: "Offline" })
      .run().lastInsertRowid
  );
  const dismissed = await api.request(`/jobs/${failedId}/dismiss`, {
    method: "POST",
  });
  assert.equal(dismissed.status, 200);
  const { dismissedAt } = (await dismissed.json()) as { dismissedAt: string };
  const dismissedAtOf = async (id: number) =>
    (
      (await (await api.request(`/jobs/${id}`)).json()) as {
        job: { dismissedAt: string | null };
      }
    ).job.dismissedAt;

  // A snapshot saved before Tasks could be dismissed has no dismissedAt.
  db.insert(schema.keyValueStore)
    .values({
      key: "kavita-state:https://older.test",
      valueJson: JSON.stringify({
        matches: [],
        history: [],
        overrides: [],
        jobs: [
          {
            id: 9001,
            type: "scan-new",
            payloadJson: "{}",
            stateJson: "{}",
            status: "completed",
            progressCurrent: 1,
            progressTotal: 1,
            resultJson: '{"warnings":2}',
            errorMessage: null,
            errorCode: null,
            createdAt: "2026-10-01 09:00:00",
            startedAt: null,
            finishedAt: "2026-10-01T09:01:00.000Z",
          },
        ],
        logs: [],
      }),
    })
    .run();
  setKavitaConnection({ baseUrl: "https://older.test", apiKey: "key" });
  assert.equal(await dismissedAtOf(9001), null);

  setKavitaConnection({ baseUrl: "https://c.test", apiKey: "key" });
  assert.equal(await dismissedAtOf(failedId), dismissedAt);
  setKavitaConnection({ baseUrl: "https://b.test", apiKey: "key" });
});

test("changing servers while a library job is queued is rejected without changing state", async () => {
  getDb()
    .insert(schema.jobs)
    .values({ type: "apply-series", payloadJson: "{}", status: "queued" })
    .run();
  const response = await api.request("/kavita/connection", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ baseUrl: "https://c.test", apiKey: "key" }),
  });
  assert.equal(response.status, 409);
  assert.equal(getKavitaConnection().baseUrl, "https://b.test");
  assert.equal(
    getDb().select().from(schema.seriesMatches).get()?.confirmed,
    false
  );
});
