import type {
  AuthStatus,
  LoggedOutReply,
  SignedInReply,
} from "../../../../server/src/contracts/replies";
import {
  ApiError,
  asReply,
  apiError,
  type RequestSignalOption,
  normalizeGetOptions,
  request,
  requestGet,
} from "./core";

export type { AuthStatus } from "../../../../server/src/contracts/replies";

declare global {
  interface Window {
    htoshoAuthPromise?: Promise<Response> | null;
  }
  var htoshoAuthPromise: Promise<Response> | null | undefined;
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
      return asReply<AuthStatus>(await res.json());
    } catch (error) {
      if (error instanceof ApiError) throw error;
    }
  }
  return requestGet<AuthStatus>("/auth/status", options);
};

export const setup = (username: string, password: string) =>
  request<SignedInReply>("/auth/setup", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });

export const login = (username: string, password: string) =>
  request<SignedInReply>("/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });

export const logout = () =>
  request<LoggedOutReply>("/auth/logout", {
    method: "POST",
  });

export const changeCredentials = (
  currentPassword: string,
  username: string,
  password: string
) =>
  request<SignedInReply>("/auth/credentials", {
    method: "PUT",
    body: JSON.stringify({ currentPassword, username, password }),
  });
