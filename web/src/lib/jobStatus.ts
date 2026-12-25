import type { Job } from "./api/jobs";

/** Whether a Task is still queued or running: it has not settled. */
export function isActive(job: Pick<Job, "status"> | null | undefined): boolean {
  return job?.status === "running" || job?.status === "queued";
}
