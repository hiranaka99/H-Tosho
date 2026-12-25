import type { IdReply } from "../../../../server/src/contracts/replies";
import type {
  UndoApproval,
  TaskUndoPage,
} from "../../../../server/src/contracts/taskUndo";
import { request, requestGet } from "./core";

export const taskUndoPreview = (
  id: number,
  after: number,
  signal: AbortSignal
) =>
  requestGet<TaskUndoPage>(`/jobs/${id}/undo-preview?after=${after}`, {
    signal,
    timeoutMs: 120_000,
  });

export const undoTask = (id: number, approval: UndoApproval) =>
  request<IdReply>(`/jobs/${id}/undo`, {
    method: "POST",
    body: JSON.stringify(approval),
  });
