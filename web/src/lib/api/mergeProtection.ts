import type {
  MergeProtectionRequest,
  MergeProtectionPreview,
} from "../../../../server/src/contracts/mergeProtection";
import { send } from "./core";

export const mergeProtectionPreview = (
  body: MergeProtectionRequest,
  signal?: AbortSignal
) =>
  send<MergeProtectionPreview>(
    "POST",
    "/merge-protection/preview",
    body,
    signal
  );
