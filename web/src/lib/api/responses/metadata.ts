import {
  arrayOf,
  isNumber,
  nullable,
  objectOf,
} from "../../../../../server/src/contracts/guards";
import { isMetadataHistoryEntry } from "../../../../../server/src/contracts/metadataHistory";

export const isMetadataHistoryPage = objectOf({
  items: arrayOf(isMetadataHistoryEntry),
  nextCursor: nullable(isNumber),
});
