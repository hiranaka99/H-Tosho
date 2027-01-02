import { isRecord } from "../../../../server/src/contracts/guards";
import {
  NOT_FROM_WEB_APP,
  VERSION_HEADER,
  WEB_APP_HEADER,
} from "../../../../server/src/contracts/webApp";
import { writeAuthSessionHint } from "../authSessionHint";

/** Replaced at build time by Vite's `define` (root package.json version). */
declare const HTOSHO_APP_VERSION: string | null | undefined;

/** App version shown in the UI, inlined at build time. */
export const APP_VERSION: string | null =
  typeof HTOSHO_APP_VERSION === "string" ? HTOSHO_APP_VERSION : null;

export class ApiError extends Error {
  public readonly details: Record<string, unknown>;
  public readonly status: number;

  constructor(
    message: string,
    details: Record<string, unknown>,
    status: number
  ) {
    super(message);
    this.details = details;
    this.status = status;
  }
}

/** Fired when a reply shows that this tab runs another version than the server. */
export const OUT_OF_DATE_EVENT = "htosho:out-of-date";

export async function apiError(res: Response): Promise<ApiError> {
  // Even a silent landing probe must clear the shared hint on an expired session.
  if (res.status === 401) writeAuthSessionHint(false);
  let message = `HTTP ${res.status}`;
  let details: Record<string, unknown> = {};
  try {
    const body: unknown = await res.json();
    if (isRecord(body)) {
      details = body;
      if (typeof details.error === "string" && details.error)
        message = details.error;
    }
  } catch {
    /* ignore */
  }
  if (details.code === NOT_FROM_WEB_APP && typeof window !== "undefined")
    window.dispatchEvent(new Event(OUT_OF_DATE_EVENT));
  return new ApiError(message, details, res.status);
}

let mismatchReported = false;

/**
 * Reports, once per page load, a server that runs another version than this
 * tab. Either side may not know its version, as in development.
 */
function compareVersion(res: Response): void {
  const serverVersion = res.headers.get(VERSION_HEADER);
  if (mismatchReported || !serverVersion || !APP_VERSION) return;
  if (serverVersion === APP_VERSION || typeof window === "undefined") return;
  mismatchReported = true;
  window.dispatchEvent(new Event(OUT_OF_DATE_EVENT));
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export interface GetRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  suppressUnauthorized?: boolean;
}

interface InternalRequestInit extends RequestInit {
  suppressUnauthorized?: boolean;
}

/**
 * Takes a reply as the type its route gives it (server/src/contracts/replies.ts).
 * The server and this bundle ship together, so its contents aren't checked again.
 */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the caller names the type its route replies with
export function asReply<T>(body: unknown): T {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server checks its replies against the same types at build time
  return body as T;
}

/**
 * Every API request goes through here: the server refuses a change that comes
 * without this header, as another app's page would send it.
 */
export async function apiFetch(
  path: string,
  init: RequestInit
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set(WEB_APP_HEADER, "1");
  const res = await fetch("/api" + path, {
    ...init,
    credentials: "same-origin",
    headers,
  });
  compareVersion(res);
  return res;
}

export async function checkedFetch(
  path: string,
  init: InternalRequestInit = {}
): Promise<Response> {
  const { suppressUnauthorized, ...fetchInit } = init;
  const headers = new Headers(fetchInit.headers);
  if (
    fetchInit.body !== undefined &&
    !(fetchInit.body instanceof FormData) &&
    !headers.has("Content-Type")
  ) {
    headers.set("Content-Type", "application/json");
  }
  const res = await apiFetch(path, { ...fetchInit, headers });
  if (
    res.status === 401 &&
    !suppressUnauthorized &&
    !path.startsWith("/auth/") &&
    typeof window !== "undefined"
  ) {
    window.dispatchEvent(new Event("htosho:unauthorized"));
  }
  if (!res.ok) throw await apiError(res);
  return res;
}

export async function request<T>(
  path: string,
  init: InternalRequestInit = {}
): Promise<T> {
  const res = await checkedFetch(path, init);
  return asReply<T>(await res.json());
}

/** Sends a mutation request, serializing `body` as JSON when provided. */
export function send<T>(
  method: "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  signal?: AbortSignal
): Promise<T> {
  return request<T>(path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
}

function getRequestInit({
  signal,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  suppressUnauthorized,
}: GetRequestOptions = {}): InternalRequestInit {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(timeoutMs);
  return {
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    suppressUnauthorized,
  };
}

export function requestGet<T>(
  path: string,
  options?: GetRequestOptions
): Promise<T> {
  return request<T>(path, getRequestInit(options));
}

/** Some queries also update stored data. Keep their timeout and cancellation. */
export function requestRefresh<T>(
  path: string,
  options?: GetRequestOptions
): Promise<T> {
  return request<T>(path, {
    method: "POST",
    ...getRequestInit(options),
  });
}
