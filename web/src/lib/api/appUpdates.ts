import type { AppUpdateStatus } from "../../../../server/src/contracts/appUpdate";
import { type RequestSignalOption, request, requestGet } from "./core";

export const appUpdateStatus = (options?: RequestSignalOption) =>
  requestGet<AppUpdateStatus>("/app-update/status", options);

export const checkAppUpdate = () =>
  request<AppUpdateStatus>("/app-update/check", { method: "POST" });
