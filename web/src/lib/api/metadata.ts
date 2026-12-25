import type { MetadataHistoryDetail } from "../../../../server/src/contracts/metadataHistory";
import type {
  RestorePreviewRequest,
  MetadataRestorePreview,
} from "../../../../server/src/contracts/metadataRestore";
import type {
  IdReply,
  MetadataHistoryPage,
} from "../../../../server/src/contracts/replies";
import { type RequestSignalOption, request, requestGet } from "./core";

export const metadataHistory = (
  id: number,
  cursor?: number,
  options?: RequestSignalOption
) =>
  requestGet<MetadataHistoryPage>(
    `/series/${id}/metadata-history${cursor ? `?cursor=${cursor}` : ""}`,
    options
  );

export const metadataHistoryDetail = (
  id: number,
  operationId: string,
  options?: RequestSignalOption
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
  request<MetadataRestorePreview>(
    `/series/${id}/metadata-history/${encodeURIComponent(operationId)}/restore-preview`,
    { method: "POST", body: JSON.stringify(body) }
  );

export const restoreMetadata = (
  id: number,
  body: {
    previewId: string;
    idempotencyKey: string;
  }
) =>
  request<IdReply>(`/series/${id}/metadata-restore`, {
    method: "POST",
    body: JSON.stringify(body),
  });
