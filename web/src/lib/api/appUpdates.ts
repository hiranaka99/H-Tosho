import type { AppUpdateStatus } from "../../../../server/src/contracts/appUpdate";
import { type GetRequestOptions, requestGet, send } from "./core";

export const appUpdateStatus = (options?: GetRequestOptions) =>
  requestGet<AppUpdateStatus>("/app-update/status", options);

export const checkAppUpdate = () =>
  send<AppUpdateStatus>("POST", "/app-update/check");
