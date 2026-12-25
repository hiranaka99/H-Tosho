import {
  arrayOf,
  isPositiveId,
  isString,
  objectOf,
  nullable,
  type Guarded,
} from "./guards.js";
import { isProtectedField } from "./metadata.js";
import type { RecordedValue } from "./metadataHistory.js";

export interface TaskUndoPage {
  nextCursor: number | null;
  items: {
    seriesId: number;
    review: string | null;
    name: string;
    operationId: string;
    matchAction?: string;
    skipReason: string | null;
    archiveCount: number;
    archiveOnly?: boolean;
    fields: {
      field: string;
      before: RecordedValue;
      protected: boolean;
      reason: string | null;
    }[];
    /** Covers the Task wrote, which an undo leaves as they are. */
    keptCovers: number;
  }[];
}

export const isUndoApproval = objectOf({
  reviews: arrayOf(
    objectOf({
      seriesId: isPositiveId,
      review: nullable(isString),
      unlock: arrayOf(isProtectedField),
    })
  ),
});
export type UndoApproval = Guarded<typeof isUndoApproval>;
export type UndoCommand = UndoApproval & {
  sourceJobId: number;
  connectionKey: string;
};
