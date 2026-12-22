import { isMetadataHistoryDetail } from "../../../../server/src/contracts/metadataHistory";
import {
  type RestorePreviewRequest,
  isMetadataRestorePreview,
} from "../../../../server/src/contracts/metadataRestore";
import { type RequestSignalOption, request, requestGet } from "./core";
import { isIdReply } from "./responses/common";
import { isMetadataHistoryPage } from "./responses/metadata";

export const metadataHistory = (
  id: number,
  cursor?: number,
  options?: RequestSignalOption
) =>
  requestGet(
    isMetadataHistoryPage,
    `/series/${id}/metadata-history${cursor ? `?cursor=${cursor}` : ""}`,
    options
  );

export const metadataHistoryDetail = (
  id: number,
  operationId: string,
  options?: RequestSignalOption
) =>
  requestGet(
    isMetadataHistoryDetail,
    `/series/${id}/metadata-history/${encodeURIComponent(operationId)}`,
    options
  );

export const metadataRestorePreview = (
  id: number,
  operationId: string,
  body: RestorePreviewRequest
) =>
  request(
    isMetadataRestorePreview,
    `/series/${id}/metadata-history/${encodeURIComponent(operationId)}/restore-preview`,
    { method: "POST", body: JSON.stringify(body) }
  );

export const restoreMetadata = (
  id: number,
  body: {
    previewId: string;
    idempotencyKey: string;
    acceptCoverConversion?: boolean;
  }
) =>
  request(isIdReply, `/series/${id}/metadata-restore`, {
    method: "POST",
    body: JSON.stringify(body),
  });
