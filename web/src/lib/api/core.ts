import { isRecord } from "../../../../server/src/contracts/guards";
import {
  NOT_FROM_WEB_APP,
  VERSION_HEADER,
  WEB_APP_HEADER,
} from "../../../../server/src/contracts/webApp";
import { APP_VERSION } from "../appVersion";
import { writeAuthSessionHint } from "../authSessionHint";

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

export type RequestSignalOption = AbortSignal | GetRequestOptions;

export function normalizeGetOptions(
  options?: RequestSignalOption
): GetRequestOptions {
  if (!options) return {};
  if (options instanceof AbortSignal) return { signal: options };
  return options;
}

function composeGetSignal(
  callerSignal?: AbortSignal,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
): AbortSignal | undefined {
  callerSignal?.throwIfAborted();
  if (!(timeoutMs > 0 && Number.isFinite(timeoutMs))) return callerSignal;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return callerSignal
    ? AbortSignal.any([timeoutSignal, callerSignal])
    : timeoutSignal;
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

function parseJsonReply<T>(
  path: string,
  res: Response,
  suppressUnauthorized?: boolean
): Promise<T> {
  if (
    res.status === 401 &&
    !suppressUnauthorized &&
    !path.startsWith("/auth/") &&
    typeof window !== "undefined"
  ) {
    window.dispatchEvent(new Event("htosho:unauthorized"));
  }
  return (async () => {
    if (!res.ok) throw await apiError(res);
    return asReply<T>(await res.json());
  })();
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

export async function request<T>(
  path: string,
  init: InternalRequestInit = {}
): Promise<T> {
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
  return parseJsonReply<T>(path, res, suppressUnauthorized);
}

function queryOptions(options?: RequestSignalOption) {
  const opts = normalizeGetOptions(options);
  return {
    signal: composeGetSignal(opts.signal, opts.timeoutMs),
    suppressUnauthorized: opts.suppressUnauthorized,
  };
}

export function requestGet<T>(
  path: string,
  options?: RequestSignalOption
): Promise<T> {
  return request<T>(path, queryOptions(options));
}

/** Some queries also update stored data. Keep their timeout and cancellation. */
export function requestRefresh<T>(
  path: string,
  options?: RequestSignalOption
): Promise<T> {
  return request<T>(path, {
    method: "POST",
    ...queryOptions(options),
  });
}
