import {
  isBoolean,
  isNumber,
  isString,
  objectOf,
  type Guard,
} from "./guards.js";

export interface NotificationSettings {
  discord: { enabled: boolean; webhookUrl: string };
  revision: number;
  destinationIdentity: string;
}

export const isNotificationSettings: Guard<NotificationSettings> = objectOf({
  discord: objectOf({ enabled: isBoolean, webhookUrl: isString }),
  revision: isNumber,
  destinationIdentity: isString,
});
