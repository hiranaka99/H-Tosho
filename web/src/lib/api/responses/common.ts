import {
  isBoolean,
  isNumber,
  objectOf,
} from "../../../../../server/src/contracts/guards";

/** `{ ok }`, the reply of most commands. */
export const isOk = objectOf({ ok: isBoolean });
/** A queued (or already running) task. */
export const isQueuedJob = objectOf({
  id: isNumber,
  alreadyRunning: isBoolean,
});

export const isIdReply = objectOf({ id: isNumber });
