import type {
  MergeProtectionRequest,
  MergeProtectionPreview,
} from "../../../../server/src/contracts/mergeProtection";
import { request } from "./core";

export const mergeProtectionPreview = (
  body: MergeProtectionRequest,
  signal?: AbortSignal
) =>
  request<MergeProtectionPreview>("/merge-protection/preview", {
    method: "POST",
    body: JSON.stringify(body),
    signal,
  });
