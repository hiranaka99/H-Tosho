import {
  type MergeProtectionRequest,
  isMergeProtectionPreview,
} from "../../../../server/src/contracts/mergeProtection";
import { request } from "./core";

export const mergeProtectionPreview = (body: MergeProtectionRequest) =>
  request(isMergeProtectionPreview, "/merge-protection/preview", {
    method: "POST",
    body: JSON.stringify(body),
  });
