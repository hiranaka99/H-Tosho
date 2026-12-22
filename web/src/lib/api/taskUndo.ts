import { isIdReply } from "./responses/common";
import type { UndoApproval } from "../../../../server/src/contracts/taskUndo";
import { request, requestGet } from "./core";
import { isTaskUndoPage } from "../../../../server/src/contracts/taskUndo";
export const taskUndoPreview = (
  id: number,
  after: number,
  signal: AbortSignal
) =>
  requestGet(isTaskUndoPage, `/jobs/${id}/undo-preview?after=${after}`, {
    signal,
    timeoutMs: 120_000,
  });

export const undoTask = (id: number, approval: UndoApproval) =>
  request(isIdReply, `/jobs/${id}/undo`, {
    method: "POST",
    body: JSON.stringify(approval),
  });
