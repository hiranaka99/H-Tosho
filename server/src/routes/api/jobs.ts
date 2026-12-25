import type {
  DismissedCountReply,
  DismissJobReply,
  Job,
  JobDetailReply,
  JobLog,
  OkReply,
  RemovedCountReply,
  RetryJobReply,
} from "../../contracts/replies.js";
import {
  parseJobCommand,
  needsDoujinFeatures,
  validateMergeDownloads,
} from "../../contracts/jobs.js";
import {
  prepareDuplicateCheck,
  findDuplicateReports,
} from "../../services/galleryDuplicates.js";
import { Hono, type Context } from "hono";
import { desc, eq } from "drizzle-orm";
import { getDb, schema } from "../../db/index.js";
import {
  jobQueue,
  type AttentionRefusal,
  type JobPayload,
} from "../../jobs/queue.js";

import {
  doujinFeaturesOn,
  DOUJIN_FEATURES_OFF,
} from "../../services/settings.js";
import { errMsg } from "../../lib/errors.js";
import { connectedClient, resolveJobContext, intParam } from "./helpers.js";
import { readJsonObject } from "../../lib/requestBody.js";
import { taskListRevision } from "../../jobs/revision.js";
import { revalidated, revisionTag } from "./revalidation.js";
import { isUndoApproval, type TaskUndoPage } from "../../contracts/taskUndo.js";
import { currentMatchConnection } from "../../services/matchSuggestions.js";
import {
  canPreviewUndo,
  previewTaskUndo,
  reviewedAll,
} from "../../services/taskUndo.js";
export const api = new Hono();
api.post("/jobs", async (c) => {
  const body = await readJsonObject(c);
  if (!body) return c.json({ error: "Provide a job command object" }, 400);
  let command;
  try {
    command = parseJobCommand(body.type, body);
    validateMergeDownloads(
      "downloads" in command.payload ? command.payload.downloads : undefined
    );
  } catch (error) {
    return c.json({ error: errMsg(error) }, 400);
  }
  const payload: JobPayload = command.payload;
  const downloads = payload.downloads;
  if (needsDoujinFeatures(command.type, downloads) && !doujinFeaturesOn())
    return c.json({ error: DOUJIN_FEATURES_OFF }, 403);
  if (command.type === "undo-task")
    return c.json({ error: "Use the Task undo preview" }, 409);
  if (command.type === "restore-metadata")
    return c.json(
      {
        error:
          "Restore requires a reviewed metadata preview; use the series restore action",
      },
      409
    );
  if (command.type === "check-watched-searches")
    return c.json(
      {
        error:
          "Use the Following check action; scheduled checks are selected by the server",
      },
      409
    );
  if (command.type === "merge-series" && downloads?.length) {
    try {
      const identities = await prepareDuplicateCheck(downloads);
      const check = await findDuplicateReports(identities, payload.sourceFiles);
      if (
        check.reports.some(
          (report) =>
            report.matches.length &&
            !downloads.find(
              (plan) =>
                plan.source === report.source &&
                plan.galleryId === report.galleryId
            )?.allowDuplicate
        )
      )
        return c.json({ error: "possible-duplicate", ...check }, 409);
    } catch (error) {
      return c.json(
        { error: "Could not check for duplicates", message: errMsg(error) },
        502
      );
    }
  }
  payload.context = await resolveJobContext(payload);
  const id = jobQueue.enqueueCommand(command, {
    context: payload.context,
    contextPendingSeriesIds: payload.contextPendingSeriesIds,
  });
  return c.json({ id }, 202);
});

// Idle polls answer 304 from the Task revision before any Task row is read.
api.get("/jobs", (c) =>
  revalidated(
    c,
    () => revisionTag("tasks", taskListRevision()),
    (): Job[] => jobQueue.list(100, "find-better-editions")
  )
);

// Registered before the /jobs/:id routes so "dismiss" is never read as an id.
api.post("/jobs/dismiss", (c) =>
  c.json<DismissedCountReply>({ dismissed: jobQueue.dismissAll() })
);

api.delete("/jobs/failed", async (c) =>
  c.json<RemovedCountReply>({ removed: await jobQueue.clearFailed() })
);

api.delete("/jobs/:id", async (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null || id <= 0) return c.json({ error: "Invalid job id" }, 400);
  const removed = await jobQueue.clearFailed(id);
  if (removed) return c.json<RemovedCountReply>({ removed });
  const found = getDb()
    .select({ id: schema.jobs.id })
    .from(schema.jobs)
    .where(eq(schema.jobs.id, id))
    .get();
  if (!found) return c.json({ error: "Job not found" }, 404);
  return c.json({ error: "Only failed jobs can be cleared" }, 409);
});

/**
 * A Task and its retained logs. `?afterLogId=<id>` returns only the log lines
 * newer than that id, oldest first, so a client watching an active Task
 * appends the tail instead of downloading the history again.
 */
api.get("/jobs/:id", (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid job id" }, 400);
  const rawCursor = c.req.query("afterLogId");
  const afterLogId = rawCursor === undefined ? undefined : intParam(rawCursor);
  if (afterLogId === null || (afterLogId !== undefined && afterLogId < 0))
    return c.json({ error: "Invalid log cursor" }, 400);
  const job = jobQueue.get(id);
  if (!job) return c.json({ error: "Job not found" }, 404);
  return c.json<JobDetailReply>({
    job: canPreviewUndo(job) ? { ...job, canPreviewUndo: true } : job,
    logs: jobQueue.logs(job.id, { afterLogId }),
  });
});

api.get("/jobs/:id/undo-preview", async (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null || id <= 0) return c.json({ error: "Invalid Task id" }, 400);
  const job = jobQueue.get(id);
  if (!job) return c.json({ error: "Task not found" }, 404);
  if (!canPreviewUndo(job))
    return c.json(
      { error: "No applied matches to preview for this Task" },
      409
    );
  const client = connectedClient();
  if (!client) return c.json({ error: "Kavita not configured" }, 409);
  const cursor = intParam(c.req.query("after") ?? "0");
  if (cursor === null || cursor < 0)
    return c.json({ error: "Invalid series cursor" }, 400);
  const page = await previewTaskUndo(client, id, cursor);
  return page
    ? c.json<TaskUndoPage>(page)
    : c.json({ error: "Kavita connection changed during preview" }, 409);
});

api.post("/jobs/:id/undo", async (c) => {
  const id = intParam(c.req.param("id"));
  const body = await readJsonObject(c);
  if (!id || id < 0 || !isUndoApproval(body))
    return c.json({ error: "Invalid Task undo approval" }, 400);
  const job = jobQueue.get(id);
  if (!job) return c.json({ error: "Task not found" }, 404);
  if (!canPreviewUndo(job) || !reviewedAll(id, body.reviews))
    return c.json({ error: "Review all series before undoing this Task" }, 409);
  return c.json(
    {
      id: jobQueue.enqueue("undo-task", {
        sourceJobId: id,
        connectionKey: currentMatchConnection(),
        reviews: body.reviews,
      }),
    },
    202
  );
});

api.post("/jobs/:id/cancel", (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid job id" }, 400);
  if (!jobQueue.cancel(id)) return c.json({ error: "Job is not active" }, 409);
  return c.json({ ok: true });
});

/**
 * Dismiss a task from, or restore it to, Needs attention: 404 for an unknown
 * task, 409 for one that is not failed or completed with warnings.
 */
function attentionChange(
  change: (id: number) => { ok: true } | AttentionRefusal,
  ineligibleError: string
) {
  return (c: Context) => {
    const id = intParam(c.req.param("id"));
    if (id === null || id <= 0) return c.json({ error: "Invalid job id" }, 400);
    const result = change(id);
    if (result.ok) return c.json<OkReply | DismissJobReply>(result);
    return result.reason === "missing"
      ? c.json({ error: "Job not found" }, 404)
      : c.json({ error: ineligibleError }, 409);
  };
}

api.post(
  "/jobs/:id/dismiss",
  attentionChange(
    (id) => jobQueue.dismiss(id),
    "Only failed tasks or tasks that completed with warnings can be dismissed"
  )
);

api.delete(
  "/jobs/:id/dismiss",
  attentionChange(
    (id) => jobQueue.undismiss(id),
    "Only failed tasks or tasks that completed with warnings can be restored to Needs attention"
  )
);

api.post("/jobs/:id/retry", (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid job id" }, 400);
  if (!doujinFeaturesOn()) {
    const job = jobQueue.get(id);
    if (job && needsDoujinFeatures(job.type, job.payload.downloads))
      return c.json({ error: DOUJIN_FEATURES_OFF }, 403);
  }
  const newId = jobQueue.retryJob(id);
  if (newId === null) return c.json({ error: "Job is not retryable" }, 409);
  return c.json<RetryJobReply>({ ok: true, id: newId });
});

api.get("/logs", (c) => c.json<JobLog[]>(jobQueue.recentLogs(300)));

api.get("/history", (c) => {
  const rows = getDb()
    .select()
    .from(schema.syncHistory)
    .orderBy(desc(schema.syncHistory.id))
    .limit(200)
    .all();
  return c.json(
    rows.map((r) => ({
      id: r.id,
      kavitaSeriesId: r.kavitaSeriesId,
      seriesTitle: r.seriesTitle,
      action: r.action,
      details: r.detailsJson,
      createdAt: r.createdAt,
    }))
  );
});
