import {
  ApiError,
  apiError,
  checkedReply,
  type RequestSignalOption,
  normalizeGetOptions,
  request,
  requestGet,
} from "./core";
import { isAuthStatus, isSignedIn, isLoggedOutReply } from "./responses/auth";
import type { DoujinFeatures } from "../../../../server/src/contracts/doujinFeatures";

declare global {
  interface Window {
    htoshoAuthPromise?: Promise<Response> | null;
  }
  var htoshoAuthPromise: Promise<Response> | null | undefined;
}

export interface AuthStatus {
  setupRequired: boolean;
  showUsageNotice?: boolean;
  authenticated: boolean;
  username: string | null;
  doujinFeatures: DoujinFeatures | null;
}

export const authStatus = async (
  options?: RequestSignalOption
): Promise<AuthStatus> => {
  const opts = normalizeGetOptions(options);
  opts.signal?.throwIfAborted();
  const pending =
    globalThis.htoshoAuthPromise ??
    (typeof window !== "undefined" ? window.htoshoAuthPromise : undefined);
  if (pending) {
    Reflect.deleteProperty(globalThis, "htoshoAuthPromise");
    if (typeof window !== "undefined") {
      Reflect.deleteProperty(window, "htoshoAuthPromise");
    }
    try {
      const res = await pending;
      if (!res.ok) throw await apiError(res);
      const body: unknown = await res.json();
      return checkedReply("/auth/status", isAuthStatus, body, res.status);
    } catch (error) {
      if (error instanceof ApiError) throw error;
    }
  }
  return requestGet(isAuthStatus, "/auth/status", options);
};

export const setup = (username: string, password: string) =>
  request(isSignedIn, "/auth/setup", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });

export const login = (username: string, password: string) =>
  request(isSignedIn, "/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });

export const logout = () =>
  request(isLoggedOutReply, "/auth/logout", {
    method: "POST",
  });

export const changeCredentials = (
  currentPassword: string,
  username: string,
  password: string
) =>
  request(isSignedIn, "/auth/credentials", {
    method: "PUT",
    body: JSON.stringify({ currentPassword, username, password }),
  });
