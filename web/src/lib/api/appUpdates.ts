import { isAppUpdateStatus } from "../../../../server/src/contracts/appUpdate";
import { type RequestSignalOption, request, requestGet } from "./core";
import { isVersionReply } from "./responses/appUpdates";

export type {
  AppUpdateStatus,
  InstallMode,
} from "../../../../server/src/contracts/appUpdate";

export const version = (options?: RequestSignalOption) =>
  requestGet(isVersionReply, "/version", options);

export const appUpdateStatus = (options?: RequestSignalOption) =>
  requestGet(isAppUpdateStatus, "/app-update/status", options);

export const checkAppUpdate = () =>
  request(isAppUpdateStatus, "/app-update/check", { method: "POST" });
