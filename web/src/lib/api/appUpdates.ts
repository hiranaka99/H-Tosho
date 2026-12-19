import { isAppUpdateStatus } from "../../../../server/src/contracts/appUpdate";
import { type RequestSignalOption, request, requestGet } from "./core";
import { isVersionReply } from "./responses/appUpdates";
import { isOk } from "./responses/common";

export type {
  AppUpdateStatus,
  DockerReplacementReason,
  DockerReplacementReasonCode,
  DockerUpdateGuidance,
  InstallMode,
  UpdateJobPhase,
  UpdateProgress,
  UpdateReleaseInfo,
} from "../../../../server/src/contracts/appUpdate";

export const version = (options?: RequestSignalOption) =>
  requestGet(isVersionReply, "/version", options);

export const appUpdateStatus = (options?: RequestSignalOption) =>
  requestGet(isAppUpdateStatus, "/app-update/status", options);

export const checkAppUpdate = () =>
  request(isAppUpdateStatus, "/app-update/check", { method: "POST" });

export const applyAppUpdate = (targetVersion: string) =>
  request(isAppUpdateStatus, "/app-update/apply", {
    method: "POST",
    body: JSON.stringify({ targetVersion }),
  });

export const dismissUpdateRollback = () =>
  request(isOk, "/app-update/dismiss-rollback", {
    method: "POST",
  });
