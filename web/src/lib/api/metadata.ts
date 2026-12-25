import type { MetadataHistoryDetail } from "../../../../server/src/contracts/metadataHistory";
import type {
  RestorePreviewRequest,
  MetadataRestorePreview,
} from "../../../../server/src/contracts/metadataRestore";
import type {
  IdReply,
  MetadataHistoryPage,
} from "../../../../server/src/contracts/replies";
import { type GetRequestOptions, requestGet, send } from "./core";

export const metadataHistory = (
  id: number,
  cursor?: number,
  options?: GetRequestOptions
) =>
  requestGet<MetadataHistoryPage>(
    `/series/${id}/metadata-history${cursor ? `?cursor=${cursor}` : ""}`,
    options
  );

export const metadataHistoryDetail = (
  id: number,
  operationId: string,
  options?: GetRequestOptions
) =>
  requestGet<MetadataHistoryDetail>(
    `/series/${id}/metadata-history/${encodeURIComponent(operationId)}`,
    options
  );

export const metadataRestorePreview = (
  id: number,
  operationId: string,
  body: RestorePreviewRequest
) =>
  send<MetadataRestorePreview>(
    "POST",
    `/series/${id}/metadata-history/${encodeURIComponent(operationId)}/restore-preview`,
    body
  );

export const restoreMetadata = (
  id: number,
  body: {
    previewId: string;
    idempotencyKey: string;
  }
) => send<IdReply>("POST", `/series/${id}/metadata-restore`, body);
