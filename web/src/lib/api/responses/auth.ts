import {
  isBoolean,
  isString,
  literal,
  nullable,
  objectOf,
  optional,
  type Guard,
} from "../../../../../server/src/contracts/guards";
import type { AuthStatus } from "../auth";
import type { DoujinFeatures } from "../../../../../server/src/contracts/doujinFeatures";

const isDoujinFeatures: Guard<DoujinFeatures> = literal(
  "unanswered",
  "on",
  "off"
);

export const isAuthStatus: Guard<AuthStatus> = objectOf({
  setupRequired: isBoolean,
  showUsageNotice: optional(isBoolean),
  authenticated: isBoolean,
  username: nullable(isString),
  doujinFeatures: nullable(isDoujinFeatures),
});

export const isSignedIn = objectOf({
  authenticated: literal(true),
  username: isString,
  doujinFeatures: isDoujinFeatures,
});

export const isLoggedOutReply = objectOf({ authenticated: literal(false) });
