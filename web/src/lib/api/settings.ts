import type {
  DownloaderSettings,
  LibraryPathMapping,
  LibraryPathMappingsReply,
  OkReply,
  ProviderInfo,
  SaveDownloaderSettingsReply,
  SaveNotificationsReply,
  SaveProviderReply,
  Settings,
  TestNotificationsReply,
  TestProviderReply,
} from "../../../../server/src/contracts/replies";
import type { TitleLanguage } from "../../../../server/src/contracts/titleLanguage";
import { type GetRequestOptions, request, requestGet, send } from "./core";

export type {
  ProviderInfo,
  Settings,
  DownloaderSettings,
  LibraryPathMapping,
} from "../../../../server/src/contracts/replies";

export const providers = (options?: GetRequestOptions) =>
  requestGet<ProviderInfo[]>("/providers", options);

export const saveProvider = (
  id: string,
  setting: { enabled?: boolean; credentials?: Record<string, string> }
) => send<SaveProviderReply>("PUT", `/providers/${id}`, setting);

export const testProvider = (id: string) =>
  request<TestProviderReply>(`/providers/${id}/test`, {
    method: "POST",
  });

export const settings = (options?: GetRequestOptions) =>
  requestGet<Settings>("/settings", options);

export const savePriorities = (priorities: string[]) =>
  send<OkReply>("PUT", "/settings/priorities", { priorities });

export const saveNotifications = (notifications: Settings["notifications"]) =>
  send<SaveNotificationsReply>("PUT", "/settings/notifications", {
    notifications,
    expectedRevision: notifications.revision,
  });

export const testNotifications = (notifications: Settings["notifications"]) =>
  send<TestNotificationsReply>("PUT", "/settings/notifications/test", {
    notifications,
  });

export const saveMatchRefreshInterval = (days: number) =>
  send<OkReply>("PUT", "/settings/match-refresh-interval", { days });

export const savePollInterval = (hours: number) =>
  send<OkReply>("PUT", "/settings/poll-interval", { hours });

export const saveWatchedSearchInterval = (minutes: number) =>
  send<OkReply>("PUT", "/settings/watched-search-interval", { minutes });

export const saveDoujinFeatures = (enabled: boolean) =>
  send<OkReply>("PUT", "/settings/doujin-features", { enabled });

export const saveTitleLanguage = (titleLanguage: TitleLanguage) =>
  send<OkReply>("PUT", "/settings/title-language", { titleLanguage });

export const saveUsageData = (enabled: boolean) =>
  send<OkReply>("PUT", "/settings/usage-data", { enabled });

export const recordUsageNotice = (action: "shown" | "dismiss") =>
  send<OkReply>("PUT", "/settings/usage-notice", { action });

export const downloaderSettings = (options?: GetRequestOptions) =>
  requestGet<DownloaderSettings>("/settings/downloader", options);

export const saveDownloaderSettings = (values: Partial<DownloaderSettings>) =>
  send<SaveDownloaderSettingsReply>("PUT", "/settings/downloader", values);

export const getLibraryPathMappings = (options?: GetRequestOptions) =>
  requestGet<LibraryPathMappingsReply>(
    "/settings/library-path-mappings",
    options
  );

export const saveLibraryPathMappings = (
  libraryPathMappings: LibraryPathMapping[]
) =>
  send<LibraryPathMappingsReply>("PUT", "/settings/library-path-mappings", {
    libraryPathMappings,
  });
