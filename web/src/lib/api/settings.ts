import type { NotificationSettings } from "../../../../server/src/contracts/notifications";
import type { TitleLanguage } from "../../../../server/src/contracts/titleLanguage";
import { type RequestSignalOption, request, requestGet } from "./core";
import { isOk } from "./responses/common";
import {
  isSettings,
  isDownloaderSettings,
  isProviderInfoList,
  isSaveProviderReply,
  isTestProviderReply,
  isSaveNotificationsReply,
  isTestNotificationsReply,
  isSaveDownloaderSettingsReply,
  isSaveLibraryPathMappingsReply,
} from "./responses/settings";

export interface ProviderInfo {
  id: string;
  name: string;
  color: string;
  helpUrl?: string | null;
  supportedTypes: string[];
  requiresCredentials: boolean;
  providesFields: string[];
  credentialFields: { key: string; label: string }[];
  enabled: boolean;
  hasCredentials: boolean;
  credentials: Record<string, string>;
}

export interface Settings {
  priorities: string[];
  notifications: NotificationSettings;
  pollIntervalHours: number;
  /** Days between scheduled provider refreshes of matched series; 0 = off. */
  matchRefreshIntervalDays: number;
  watchedSearchIntervalMinutes: number;
  /** Which provider title H-Tosho proposes and applies. */
  titleLanguage: TitleLanguage;
  /** Send the anonymous usage report once a day. On unless the user turns it off. */
  sendUsageData: boolean;
  showUsageNotice: boolean;
}

export interface DownloaderSettings {
  downloadDirectory: string;
  libraryPathMappings?: LibraryPathMapping[];
  format: "cbz" | "folder";
  maxConcurrentDownloads: number;
  maxImageConcurrency: number;
  requestDelayMs: number;
  autoSyncKavita: boolean;
  nhentaiApiKey: string;
  /** Tag names to exclude from all nHentai searches (e.g. "loli", "big breasts"). */
  nhentaiBannedTags: string[];
  /** Tag names to exclude from all Hitomi searches (e.g. "loli", "artist:foo"). */
  hitomiBannedTags: string[];
  /** Tag names to exclude from all E-Hentai/ExHentai searches. */
  ehentaiBannedTags: string[];
}

export interface LibraryPathMapping {
  kavitaPath: string;
  localPath: string;
}

export const providers = (options?: RequestSignalOption) =>
  requestGet(isProviderInfoList, "/providers", options);

export const saveProvider = (
  id: string,
  setting: { enabled?: boolean; credentials?: Record<string, string> }
) =>
  request(isSaveProviderReply, `/providers/${id}`, {
    method: "PUT",
    body: JSON.stringify(setting),
  });

export const testProvider = (id: string) =>
  request(isTestProviderReply, `/providers/${id}/test`, {
    method: "POST",
  });

export const settings = (options?: RequestSignalOption) =>
  requestGet(isSettings, "/settings", options);

export const savePriorities = (priorities: string[]) =>
  request(isOk, "/settings/priorities", {
    method: "PUT",
    body: JSON.stringify({ priorities }),
  });

export const saveNotifications = (notifications: Settings["notifications"]) =>
  request(isSaveNotificationsReply, "/settings/notifications", {
    method: "PUT",
    body: JSON.stringify({
      notifications,
      expectedRevision: notifications.revision,
    }),
  });

export const testNotifications = (notifications: Settings["notifications"]) =>
  request(isTestNotificationsReply, "/settings/notifications/test", {
    method: "PUT",
    body: JSON.stringify({ notifications }),
  });

export const saveMatchRefreshInterval = (days: number) =>
  request(isOk, "/settings/match-refresh-interval", {
    method: "PUT",
    body: JSON.stringify({ days }),
  });

export const savePollInterval = (hours: number) =>
  request(isOk, "/settings/poll-interval", {
    method: "PUT",
    body: JSON.stringify({ hours }),
  });

export const saveWatchedSearchInterval = (minutes: number) =>
  request(isOk, "/settings/watched-search-interval", {
    method: "PUT",
    body: JSON.stringify({ minutes }),
  });

export const saveDoujinFeatures = (enabled: boolean) =>
  request(isOk, "/settings/doujin-features", {
    method: "PUT",
    body: JSON.stringify({ enabled }),
  });

export const saveTitleLanguage = (titleLanguage: TitleLanguage) =>
  request(isOk, "/settings/title-language", {
    method: "PUT",
    body: JSON.stringify({ titleLanguage }),
  });

export const saveUsageData = (enabled: boolean) =>
  request(isOk, "/settings/usage-data", {
    method: "PUT",
    body: JSON.stringify({ enabled }),
  });

export const recordUsageNotice = (action: "shown" | "dismiss") =>
  request(isOk, "/settings/usage-notice", {
    method: "PUT",
    body: JSON.stringify({ action }),
  });

export const downloaderSettings = (options?: RequestSignalOption) =>
  requestGet(isDownloaderSettings, "/settings/downloader", options);

export const saveDownloaderSettings = ({
  libraryPathMappings: _mappings,
  ...values
}: DownloaderSettings) =>
  request(isSaveDownloaderSettingsReply, "/settings/downloader", {
    method: "PUT",
    body: JSON.stringify(values),
  });

export const getLibraryPathMappings = (options?: RequestSignalOption) =>
  requestGet(
    isSaveLibraryPathMappingsReply,
    "/settings/library-path-mappings",
    options
  );

export const saveLibraryPathMappings = (
  libraryPathMappings: LibraryPathMapping[]
) =>
  request(isSaveLibraryPathMappingsReply, "/settings/library-path-mappings", {
    method: "PUT",
    body: JSON.stringify({ libraryPathMappings }),
  });
