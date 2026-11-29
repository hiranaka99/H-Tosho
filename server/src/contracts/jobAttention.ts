import type { JobStatus } from "./jobs.js";

/**
 * Which Tasks need the user's attention. Shared by the server (dismiss
 * eligibility) and the web app (Needs attention tab, sidebar count) so both
 * agree on exactly the same rows. Pure: no I/O.
 */
export interface AttentionJob {
  status: JobStatus;
  result: unknown;
  /** UTC ISO-8601 time the user dismissed the task from Needs attention. */
  dismissedAt?: string | null;
}

/** A recorded result that carries warnings, errors or unconfirmed work. */
export function hasWarnings(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  return Object.entries(result as Record<string, unknown>).some(
    ([key, value]) => {
      if (
        /^(warnings?|errors?|failed|notificationFailed|notificationUnknown|unknown)$/i.test(
          key
        )
      ) {
        if (Array.isArray(value)) return value.length > 0;
        if (typeof value === "object" && value !== null)
          return Object.keys(value).length > 0;
        return typeof value === "number" ? value > 0 : Boolean(value);
      }
      return typeof value === "object" && hasWarnings(value);
    }
  );
}

/** The only statuses a task can have while it is eligible for Needs attention. */
export const ATTENTION_STATUSES = [
  "failed",
  "completed",
] as const satisfies readonly JobStatus[];

/**
 * Failed work, or work that finished but left something behind for the user
 * to look at, whether or not it was dismissed. Only these tasks can be
 * dismissed from (or restored to) Needs attention.
 */
export function isAttentionEligible(job: AttentionJob): boolean {
  return (
    job.status === "failed" ||
    (job.status === "completed" && hasWarnings(job.result))
  );
}

/** An eligible task the user has not dismissed yet. */
export function needsAttention(job: AttentionJob): boolean {
  return isAttentionEligible(job) && !job.dismissedAt;
}
