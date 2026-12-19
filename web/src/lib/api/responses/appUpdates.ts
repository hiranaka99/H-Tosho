import {
  isString,
  nullable,
  objectOf,
} from "../../../../../server/src/contracts/guards";

export const isVersionReply = objectOf({ version: nullable(isString) });
