import {
  arrayOf,
  isBoolean,
  isNumber,
  isString,
  isStringArray,
  isStringRecord,
  literal,
  maybe,
  objectOf,
  optional,
  type Guard,
} from "../../../../../server/src/contracts/guards";
import { isNotificationSettings } from "../../../../../server/src/contracts/notifications";
import { isTitleLanguage } from "../../../../../server/src/contracts/titleLanguage";
import type {
  ProviderInfo,
  Settings,
  DownloaderSettings,
  LibraryPathMapping,
} from "../settings";

export const isProviderInfo: Guard<ProviderInfo> = objectOf({
  id: isString,
  name: isString,
  color: isString,
  helpUrl: maybe(isString),
  supportedTypes: isStringArray,
  requiresCredentials: isBoolean,
  providesFields: isStringArray,
  credentialFields: arrayOf(objectOf({ key: isString, label: isString })),
  enabled: isBoolean,
  hasCredentials: isBoolean,
  credentials: isStringRecord,
});

export const isSettings: Guard<Settings> = objectOf({
  priorities: isStringArray,
  notifications: isNotificationSettings,
  pollIntervalHours: isNumber,
  matchRefreshIntervalDays: isNumber,
  watchedSearchIntervalMinutes: isNumber,
  titleLanguage: isTitleLanguage,
  sendUsageData: isBoolean,
  showUsageNotice: isBoolean,
});

export const isLibraryPathMapping: Guard<LibraryPathMapping> = objectOf({
  kavitaPath: isString,
  localPath: isString,
});

export const isDownloaderSettings: Guard<DownloaderSettings> = objectOf({
  downloadDirectory: isString,
  libraryPathMappings: optional(arrayOf(isLibraryPathMapping)),
  format: literal("cbz", "folder"),
  maxConcurrentDownloads: isNumber,
  maxImageConcurrency: isNumber,
  requestDelayMs: isNumber,
  autoSyncKavita: isBoolean,
  nhentaiApiKey: isString,
  nhentaiBannedTags: isStringArray,
  hitomiBannedTags: isStringArray,
  ehentaiBannedTags: isStringArray,
});

export const isProviderInfoList = arrayOf(isProviderInfo);
export const isSaveProviderReply = objectOf({
  ok: isBoolean,
  provider: isProviderInfo,
});
export const isTestProviderReply = objectOf({
  ok: isBoolean,
  error: optional(isString),
});
export const isSaveNotificationsReply = objectOf({
  ok: isBoolean,
  notifications: isNotificationSettings,
});
export const isTestNotificationsReply = objectOf({ discord: isString });

export const isSaveDownloaderSettingsReply = objectOf({
  ok: isBoolean,
  settings: isDownloaderSettings,
});
const isLibraryPathMappingList = arrayOf(isLibraryPathMapping);
export const isSaveLibraryPathMappingsReply = objectOf({
  libraryPathMappings: isLibraryPathMappingList,
});
