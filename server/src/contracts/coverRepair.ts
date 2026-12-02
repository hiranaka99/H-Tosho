import { anyOf, isString, literal, objectOf, type Guard } from "./guards.js";

/** Which step restored a missing series cover. */
export type CoverRepairPath = "kavita-refresh" | "first-page";

export type CoverRepairOutcome =
  /** Kavita already has a series cover; nothing was done. */
  | { status: "present" }
  /** Automatic repair left a protected cover alone; nothing was done. */
  | { status: "protected" }
  | { status: "repaired"; path: CoverRepairPath };

export const isCoverRepairOutcome: Guard<CoverRepairOutcome> = anyOf(
  objectOf({ status: literal("present", "protected") }),
  objectOf({
    status: literal("repaired"),
    path: literal("kavita-refresh", "first-page"),
  })
);

/**
 * An automatic repair after one of H-Tosho's own operations. A failed repair
 * does not fail the operation, so the failure is reported instead.
 */
export type AutomaticCoverRepair =
  CoverRepairOutcome | { status: "failed"; error: string };

export const isAutomaticCoverRepair: Guard<AutomaticCoverRepair> = anyOf(
  isCoverRepairOutcome,
  objectOf({ status: literal("failed"), error: isString })
);
