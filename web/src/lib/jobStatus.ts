import type { Job } from "./api";

export function isActive(job: Job): boolean {
  return job.status === "running" || job.status === "queued";
}
