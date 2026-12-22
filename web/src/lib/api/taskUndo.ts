import { requestGet } from "./core";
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
