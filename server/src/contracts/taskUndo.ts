import {
  arrayOf,
  isNumber,
  isPositiveId,
  isBoolean,
  isString,
  objectOf,
  nullable,
  optional,
  type Guarded,
} from "./guards.js";
import { isRecordedValue } from "./metadataHistory.js";
import { isCoverRestorePreview } from "./metadataCovers.js";

export const isTaskUndoPage = objectOf({
  nextCursor: nullable(isNumber),
  items: arrayOf(
    objectOf({
      seriesId: isNumber,
      review: nullable(isString),
      name: isString,
      operationId: isString,
      skipReason: nullable(isString),
      archiveCount: isNumber,
      archiveOnly: optional(isBoolean),
      fields: arrayOf(
        objectOf({
          field: isString,
          before: isRecordedValue,
          protected: isBoolean,
          reason: nullable(isString),
        })
      ),
      covers: arrayOf(isCoverRestorePreview),
      coverProtected: isBoolean,
      unavailableCovers: isNumber,
    })
  ),
});
export type TaskUndoPage = Guarded<typeof isTaskUndoPage>;

export const isUndoApproval = objectOf({
  reviews: arrayOf(
    objectOf({
      seriesId: isPositiveId,
      review: nullable(isString),
      unlock: arrayOf(isString),
    })
  ),
  acceptCoverConversion: isBoolean,
});
export type UndoApproval = Guarded<typeof isUndoApproval>;
export type UndoCommand = UndoApproval & {
  sourceJobId: number;
  connectionKey: string;
};
