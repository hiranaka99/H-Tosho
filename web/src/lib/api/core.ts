import {
  isRecord,
  mismatchPath,
  type Guard,
} from "../../../../server/src/contracts/guards";
import { writeAuthSessionHint } from "../authSessionHint";

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly details: Record<string, unknown>,
    public readonly status: number
  ) {
    super(message);
  }
}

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
  return new ApiError(message, details, res.status);
}

/**
 * An in-app update can leave an older browser bundle talking to a newer server.
 * Check every reply with its domain guard and name the mismatching field in
 * the ApiError so the caller can diagnose a contract mismatch.
 */
export function checkedReply<T>(
  path: string,
  guard: Guard<T>,
  body: unknown,
  status: number
): T {
  if (guard(body)) return body;
  const field = mismatchPath(guard, body);
  throw new ApiError(
    "The server sent an unexpected response. Reload the page if H-Tosho was just updated.",
    { path, ...(field ? { field } : {}) },
    status
  );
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

function parseJsonReply<T>(
  guard: Guard<T>,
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
    const body: unknown = await res.json();
    return checkedReply(path, guard, body, res.status);
  })();
}

export async function request<T>(
  guard: Guard<T>,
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
  const res = await fetch("/api" + path, {
    ...fetchInit,
    credentials: "same-origin",
    headers,
  });
  return parseJsonReply(guard, path, res, suppressUnauthorized);
}

export function requestGet<T>(
  guard: Guard<T>,
  path: string,
  options?: RequestSignalOption
): Promise<T> {
  const opts = normalizeGetOptions(options);
  return request(guard, path, {
    signal: composeGetSignal(opts.signal, opts.timeoutMs),
    suppressUnauthorized: opts.suppressUnauthorized,
  });
}
