import {
  arrayOf,
  isNumber,
  isBoolean,
  isString,
  objectOf,
  nullable,
  type Guarded,
} from "./guards.js";
import { isRecordedValue } from "./metadataHistory.js";
import { isCoverRestorePreview } from "./metadataCovers.js";

export const isTaskUndoPage = objectOf({
  nextCursor: nullable(isNumber),
  items: arrayOf(
    objectOf({
      seriesId: isNumber,
      name: isString,
      operationId: isString,
      skipReason: nullable(isString),
      archiveCount: isNumber,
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
