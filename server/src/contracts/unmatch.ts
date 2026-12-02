import {
  anyOf,
  isBoolean,
  isString,
  literal,
  objectOf,
  optional,
  type Guard,
} from "./guards.js";
import {
  isCoverRepairOutcome,
  type CoverRepairOutcome,
} from "./coverRepair.js";

/**
 * What happened to the series cover after an unmatch. A failed repair does not
 * fail the unmatch: the match is already gone, so the failure is reported.
 */
export type UnmatchCoverRepair =
  CoverRepairOutcome | { status: "failed"; error: string };

export interface UnmatchResult {
  removed: boolean;
  /** Present when a match was removed. */
  coverRepair?: UnmatchCoverRepair;
}

export const isUnmatchCoverRepair: Guard<UnmatchCoverRepair> = anyOf(
  isCoverRepairOutcome,
  objectOf({ status: literal("failed"), error: isString })
);

export const isUnmatchResponse: Guard<UnmatchResult & { ok: boolean }> =
  objectOf({
    ok: isBoolean,
    removed: isBoolean,
    coverRepair: optional(isUnmatchCoverRepair),
  });
