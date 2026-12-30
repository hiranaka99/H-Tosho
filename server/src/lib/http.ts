import * as fsp from "node:fs/promises";
import { abortError } from "./abort.js";
import { BufferedWriter } from "./bufferedWriter.js";

/**
 * Small shared HTTP helpers for outbound calls to providers & Kavita.
 */

export interface HttpResponse {
  status: number;
  /** The parsed JSON body (raw text when it is not JSON), unchecked: callers narrow it with a guard. */
  data: unknown;
  headers: Headers;
}

const GLOBAL_DISPATCHER_SYMBOLS = [
  Symbol.for("undici.globalDispatcher.2"),
  Symbol.for("undici.globalDispatcher.1"),
] as const;

type AgentConstructor = new (options: {
  keepAliveTimeout: number;
  keepAliveMaxTimeout: number;
}) => object;

function readDispatcher(sym: symbol): unknown {
  return Reflect.get(globalThis, sym);
}

function isPlainAgent(
  value: unknown
): value is { constructor: AgentConstructor } {
  if (!value || typeof value !== "object") return false;
  const ctor: unknown = value.constructor;
  return typeof ctor === "function" && ctor.name === "Agent";
}

/**
 * Raise Node's built-in fetch keep-alive timeout from undici's 4-second default
 * (default 30s, capped at 60s when servers advertise longer Keep-Alive headers)
 * so interactive Kavita and provider calls reuse warm TCP/TLS sockets.
 */
export function configureOutboundHttpDispatcher(
  keepAliveTimeout = 30_000,
  keepAliveMaxTimeout = 60_000
): boolean {
  try {
    let targetSym = GLOBAL_DISPATCHER_SYMBOLS.find(
      (sym) => readDispatcher(sym) !== undefined
    );
    if (!targetSym) {
      // Node initializes the global undici dispatcher lazily on the first fetch call.
      void globalThis
        .fetch("http://127.0.0.1:0", { signal: AbortSignal.abort() })
        .catch(() => {});
      targetSym = GLOBAL_DISPATCHER_SYMBOLS.find(
        (sym) => readDispatcher(sym) !== undefined
      );
    }
    if (!targetSym) return false;
    const existing = readDispatcher(targetSym);
    if (!isPlainAgent(existing)) return false;
    const AgentCtor = existing.constructor;
    Reflect.set(
      globalThis,
      targetSym,
      new AgentCtor({ keepAliveTimeout, keepAliveMaxTimeout })
    );
    return true;
  } catch {
    return false;
  }
}

/** The User-Agent for hosts that refuse clients that do not look like a browser. */
export const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 H-Tosho/1.0";

/** Release an unread response body so undici can reuse the connection. */
export function discardBody(res: Response): void {
  void res.body?.cancel().catch(() => undefined);
}

/** A signal that fires after `timeoutMs` or when the caller aborts, whichever is first. */
function withTimeout(init: RequestInit, timeoutMs: number): AbortSignal {
  init.signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(timeoutMs);
  return init.signal ? AbortSignal.any([timeout, init.signal]) : timeout;
}

/** Fetch and parse a reply of any status; callers check `status` themselves. */
export async function fetchJson(
  url: string,
  init: RequestInit = {},
  timeoutMs = 15_000
): Promise<HttpResponse> {
  const res = await fetch(url, {
    ...init,
    signal: withTimeout(init, timeoutMs),
    redirect: "follow",
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers };
}

/** A response body is larger than its reader accepts. */
export class SizeCapError extends Error {
  constructor() {
    super("Response exceeds size cap");
  }
}

/** Read a response body into a Buffer, throwing once the byte cap is exceeded. */
export async function readBodyWithCap(
  res: Response,
  maxBytes: number
): Promise<Buffer> {
  if (Number(res.headers.get("content-length")) > maxBytes) {
    discardBody(res);
    throw new SizeCapError();
  }
  if (!res.body) return Buffer.alloc(0);
  const reader: ReadableStreamDefaultReader<unknown> = res.body.getReader();
  const chunks: Buffer[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value instanceof Uint8Array) {
      received += value.byteLength;
      if (received > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new SizeCapError();
      }
      // Zero-copy view; the single concat below is the only copy.
      chunks.push(
        Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      );
    }
  }
  // Always concat (even a single chunk) so a cached entry never pins a
  // larger pooled upstream ArrayBuffer.
  return Buffer.concat(chunks, received);
}

export async function fetchBuffer(
  url: string,
  init: RequestInit = {},
  timeoutMs = 30_000
): Promise<Buffer> {
  const res = await fetch(url, {
    ...init,
    signal: withTimeout(init, timeoutMs),
    redirect: "follow",
  });
  if (!res.ok) {
    discardBody(res);
    throw new HttpStatusError(
      `Download failed: HTTP ${res.status}`,
      res.status,
      parseRetryAfterMs(res.headers, MAX_DOWNLOAD_RETRY_DELAY_MS)
    );
  }
  return Buffer.from(await res.arrayBuffer());
}

/** Callbacks for byte-level progress while a response body streams in. */
export interface StreamProgressHandlers {
  /** Invoked before each (re)attempt begins — useful for resetting per-item counters. */
  onAttemptStart?: () => void;
  /** Invoked after each received chunk with cumulative bytes and the known total (or null). */
  onProgress?: (receivedBytes: number, totalBytes: number | null) => void;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(abortError(signal?.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

const RETRYABLE_STATUS: Record<number, true> = {
  429: true,
  502: true,
  503: true,
  504: true,
};

/** HTTP status error carrying any server-advised Retry-After delay (ms). */
export class HttpStatusError extends Error {
  public readonly status: number;
  public readonly retryAfterMs: number | null;

  constructor(
    message: string,
    status: number,
    retryAfterMs: number | null = null
  ) {
    super(message);
    this.name = "HttpStatusError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Whether an HTTP status says that what was asked for is gone, not that the server is in trouble. */
export const isGone = (status: number): boolean =>
  status === 404 || status === 410;

/** Parse a Retry-After header (delay seconds or HTTP date) into ms; null when absent/invalid. */
export function parseRetryAfterMs(
  headers: Headers | Record<string, string | string[] | undefined> | undefined,
  maxMs = 15_000
): number | null {
  if (!headers) return null;
  const raw =
    headers instanceof Headers
      ? headers.get("retry-after")
      : (() => {
          const value = headers["retry-after"];
          return Array.isArray(value) ? value[0] : (value ?? null);
        })();
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.max(0, Math.min(secs * 1000, maxMs));
  const date = Date.parse(raw);
  return Number.isNaN(date)
    ? null
    : Math.max(0, Math.min(date - Date.now(), maxMs));
}

/** Maximum source-directed wait for page, gallery and queue retries. */
export const MAX_DOWNLOAD_RETRY_DELAY_MS = 5 * 60_000;

const JSON_ATTEMPTS = 3;

/**
 * fetchJson with retry on transient upstream failures: HTTP 429/502/503/504 and
 * network errors. Honors Retry-After when present, otherwise exponential
 * backoff. The last reply is returned whatever its status.
 */
export async function fetchJsonRetry(
  url: string,
  init: RequestInit = {},
  timeoutMs = 15_000
): Promise<HttpResponse> {
  for (let attempt = 1; ; attempt++) {
    let res: HttpResponse;
    try {
      res = await fetchJson(url, init, timeoutMs);
    } catch (e) {
      init.signal?.throwIfAborted();
      if (attempt >= JSON_ATTEMPTS) throw e;
      await sleep(
        Math.min(500 * 2 ** (attempt - 1), 4000),
        init.signal ?? undefined
      );
      continue;
    }
    if (RETRYABLE_STATUS[res.status] && attempt < JSON_ATTEMPTS) {
      await sleep(
        parseRetryAfterMs(res.headers) ??
          Math.min(500 * 2 ** (attempt - 1), 4000),
        init.signal ?? undefined
      );
      continue;
    }
    return res;
  }
}

/**
 * Map over items with at most `limit` calls in flight. The first failure stops
 * workers from claiming new items, but all in-flight calls are awaited before
 * the error is rethrown so callers can safely release shared cancellation state.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let next = 0;
  let failed = false;
  let firstError: unknown;
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      for (;;) {
        if (failed) return;
        const i = next++;
        if (i >= items.length) return;
        try {
          results[i] = await fn(items[i], i);
        } catch (error) {
          if (!failed) firstError = error;
          failed = true;
          return;
        }
      }
    }
  );
  await Promise.all(workers);
  if (failed) throw firstError;
  return results;
}

export interface FetchToFileOptions {
  /** Reject HTML/XHTML bodies returned with HTTP 200 (e.g. CDN error or challenge pages). */
  rejectHtml?: boolean;
}

/** Target size of coalesced writes while streaming a body to disk. */
const STREAM_WRITE_COALESCE_BYTES = 256 * 1024;

/**
 * Fetch a URL straight to a file, streaming the body to disk so page-sized
 * images never transit RAM twice. Writes to `destPath + '.part'` and atomically renames on success so
 * consumers only ever see complete files; the .part file is removed on
 * failure. `timeoutMs` aborts an idle transfer, not a slow transfer receiving bytes.
 * Returns the number of bytes written.
 */
export async function fetchToFileStreaming(
  url: string,
  init: RequestInit,
  destPath: string,
  handlers: StreamProgressHandlers = {},
  timeoutMs = 30_000,
  opts: FetchToFileOptions = {}
): Promise<number> {
  init.signal?.throwIfAborted();
  const partPath = `${destPath}.part`;
  // Opened lazily, once a 2xx response is in hand: failed requests (404s,
  // challenges, timeouts) never touch the filesystem.
  let file: fsp.FileHandle | undefined;
  const controller = new AbortController();
  const signal = init.signal
    ? AbortSignal.any([controller.signal, init.signal])
    : controller.signal;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // Restart the idle window in place instead of allocating a timer per chunk.
  const armTimer = (): void => {
    timer.refresh();
  };
  let reader: ReadableStreamDefaultReader<unknown> | undefined;
  try {
    signal.throwIfAborted();
    const res = await fetch(url, { ...init, signal, redirect: "follow" });
    if (!res.ok) {
      discardBody(res);
      throw new HttpStatusError(
        `Download failed: HTTP ${res.status}`,
        res.status,
        parseRetryAfterMs(res.headers, MAX_DOWNLOAD_RETRY_DELAY_MS)
      );
    }
    armTimer(); // headers received — start the idle window for the body
    if (opts.rejectHtml) {
      const mediaType = (res.headers.get("content-type") ?? "")
        .split(";")[0]
        .trim()
        .toLowerCase();
      if (mediaType === "text/html" || mediaType === "application/xhtml+xml") {
        discardBody(res);
        throw new Error(
          "Download failed: unexpected HTML response instead of image"
        );
      }
    }
    const lengthHeader = res.headers.get("content-length");
    const parsedLength = lengthHeader ? Number(lengthHeader) : NaN;
    const totalBytes =
      Number.isFinite(parsedLength) && parsedLength > 0 ? parsedLength : null;
    const hasEncoding = Boolean(res.headers.get("content-encoding"));
    handlers.onAttemptStart?.();

    if (!res.body) throw new Error("Empty response body (0 bytes)");
    reader = res.body.getReader();
    file = await fsp.open(partPath, "w");
    const writer = new BufferedWriter(
      file,
      "the downloaded file",
      STREAM_WRITE_COALESCE_BYTES
    );
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (value instanceof Uint8Array) {
        armTimer(); // bytes arrived — reset the idle window
        await writer.write(value);
        handlers.onProgress?.(writer.offset, totalBytes);
      }
    }
    await writer.flush();
    const written = writer.offset;
    if (written === 0) throw new Error("Empty response body (0 bytes)");
    if (totalBytes !== null && !hasEncoding && written < totalBytes) {
      throw new Error(
        `Incomplete download: received ${written} of ${totalBytes} bytes`
      );
    }
    await file.close();
    await fsp.rename(partPath, destPath);
    return written;
  } catch (e) {
    await reader?.cancel().catch(() => {});
    if (file) {
      await file.close().catch(() => {});
      await fsp.unlink(partPath).catch(() => {});
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
