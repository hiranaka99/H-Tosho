import {
  isBoolean,
  isString,
  literal,
  nullable,
  objectOf,
  type Guard,
} from "../../../../../server/src/contracts/guards";
import type { AuthStatus } from "../auth";

export const isAuthStatus: Guard<AuthStatus> = objectOf({
  setupRequired: isBoolean,
  authenticated: isBoolean,
  username: nullable(isString),
});

export const isSignedIn = objectOf({
  authenticated: literal(true),
  username: isString,
});

export const isLoggedOutReply = objectOf({ authenticated: literal(false) });
