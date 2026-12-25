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
import { type RequestSignalOption, request, requestGet } from "./core";

export type {
  ProviderInfo,
  Settings,
  DownloaderSettings,
  LibraryPathMapping,
} from "../../../../server/src/contracts/replies";

export const providers = (options?: RequestSignalOption) =>
  requestGet<ProviderInfo[]>("/providers", options);

export const saveProvider = (
  id: string,
  setting: { enabled?: boolean; credentials?: Record<string, string> }
) =>
  request<SaveProviderReply>(`/providers/${id}`, {
    method: "PUT",
    body: JSON.stringify(setting),
  });

export const testProvider = (id: string) =>
  request<TestProviderReply>(`/providers/${id}/test`, {
    method: "POST",
  });

export const settings = (options?: RequestSignalOption) =>
  requestGet<Settings>("/settings", options);

export const savePriorities = (priorities: string[]) =>
  request<OkReply>("/settings/priorities", {
    method: "PUT",
    body: JSON.stringify({ priorities }),
  });

export const saveNotifications = (notifications: Settings["notifications"]) =>
  request<SaveNotificationsReply>("/settings/notifications", {
    method: "PUT",
    body: JSON.stringify({
      notifications,
      expectedRevision: notifications.revision,
    }),
  });

export const testNotifications = (notifications: Settings["notifications"]) =>
  request<TestNotificationsReply>("/settings/notifications/test", {
    method: "PUT",
    body: JSON.stringify({ notifications }),
  });

export const saveMatchRefreshInterval = (days: number) =>
  request<OkReply>("/settings/match-refresh-interval", {
    method: "PUT",
    body: JSON.stringify({ days }),
  });

export const savePollInterval = (hours: number) =>
  request<OkReply>("/settings/poll-interval", {
    method: "PUT",
    body: JSON.stringify({ hours }),
  });

export const saveWatchedSearchInterval = (minutes: number) =>
  request<OkReply>("/settings/watched-search-interval", {
    method: "PUT",
    body: JSON.stringify({ minutes }),
  });

export const saveDoujinFeatures = (enabled: boolean) =>
  request<OkReply>("/settings/doujin-features", {
    method: "PUT",
    body: JSON.stringify({ enabled }),
  });

export const saveTitleLanguage = (titleLanguage: TitleLanguage) =>
  request<OkReply>("/settings/title-language", {
    method: "PUT",
    body: JSON.stringify({ titleLanguage }),
  });

export const saveUsageData = (enabled: boolean) =>
  request<OkReply>("/settings/usage-data", {
    method: "PUT",
    body: JSON.stringify({ enabled }),
  });

export const recordUsageNotice = (action: "shown" | "dismiss") =>
  request<OkReply>("/settings/usage-notice", {
    method: "PUT",
    body: JSON.stringify({ action }),
  });

export const downloaderSettings = (options?: RequestSignalOption) =>
  requestGet<DownloaderSettings>("/settings/downloader", options);

export const saveDownloaderSettings = ({
  libraryPathMappings: _mappings,
  ...values
}: DownloaderSettings) =>
  request<SaveDownloaderSettingsReply>("/settings/downloader", {
    method: "PUT",
    body: JSON.stringify(values),
  });

export const getLibraryPathMappings = (options?: RequestSignalOption) =>
  requestGet<LibraryPathMappingsReply>(
    "/settings/library-path-mappings",
    options
  );

export const saveLibraryPathMappings = (
  libraryPathMappings: LibraryPathMapping[]
) =>
  request<LibraryPathMappingsReply>("/settings/library-path-mappings", {
    method: "PUT",
    body: JSON.stringify({ libraryPathMappings }),
  });
