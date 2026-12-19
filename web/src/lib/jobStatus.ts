import type { Job } from "./api/jobs";

/** Whether a Task is still queued or running: it has not settled. */
export function isActive(job: Pick<Job, "status">): boolean {
  return job.status === "running" || job.status === "queued";
}
