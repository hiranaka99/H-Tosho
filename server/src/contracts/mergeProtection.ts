import {
  isProtectedField,
  type FieldPolicy,
  type ProtectedField,
} from "./metadata.js";
import {
  arrayOf,
  isBoolean,
  isNumber,
  isString,
  isStringArray,
  literal,
  objectOf,
  type Guard,
} from "./guards.js";

/** Review hints are verified against authoritative indexed files; they never authorize a write. */
export interface MergeProtectionRequest {
  seriesId?: number;
  sourceSeriesIds?: number[];
  sourceFiles?: string[];
  targetDir?: string;
  seriesName?: string;
}

export interface MergeProtectionSeries extends FieldPolicy {
  seriesId: number;
  libraryId: number;
  name: string;
  role: "source" | "target";
  titleChange: boolean;
}

export interface MergeProtectionPreview {
  series: MergeProtectionSeries[];
  inheritedFields: ProtectedField[];
  unassociatedArchives: number;
  canQueue: boolean;
  warnings: string[];
}

/** Server-only, durable evidence saved before a merge can move files or publish downloads. */
export interface MergeProtectionState {
  connectionKey: string;
  sourceSeriesIds: number[];
  targetSeriesId?: number;
  policies: {
    seriesId: number;
    revision: number;
    lockedFields: ProtectedField[];
  }[];
  inheritedFields: ProtectedField[];
  seriesName: string;
  targetDir: string;
  libraryId?: number;
  /**
   * The highest Kavita series id the merge saw when it first claimed
   * protection. Kavita never reuses series ids, so a series it creates later
   * (such as a regrouped target) has a higher id; a series at or below this
   * that the merge does not name cannot have indexed its archives since.
   * Absent on merges saved before it was recorded.
   */
  seriesIdCeiling?: number;
  archives: { path: string; seriesId?: number }[];
  completedTargetSeriesId?: number;
  /**
   * The completed target whose missing cover this Retry Family already
   * checked, so no retry of the family checks or repairs it again.
   */
  coverCheckedSeriesId?: number;
  identities: { seriesId: number; libraryId: number; folderPath?: string }[];
  rootJobId?: number;
  /** Download row paths keyed by the canonical archive path, retained across retries. */
  sourceAliases?: Record<string, string[]>;
  moves?: {
    source: string;
    destination: string;
    sha256: string;
    status: "pending" | "published";
  }[];
}

export const isMergeProtectionPreview: Guard<MergeProtectionPreview> = objectOf(
  {
    series: arrayOf(
      objectOf({
        lockedFields: arrayOf(isProtectedField),
        revision: isNumber,
        seriesId: isNumber,
        libraryId: isNumber,
        name: isString,
        role: literal("source", "target"),
        titleChange: isBoolean,
      })
    ),
    inheritedFields: arrayOf(isProtectedField),
    unassociatedArchives: isNumber,
    canQueue: isBoolean,
    warnings: isStringArray,
  }
);
