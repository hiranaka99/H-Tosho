import * as fsp from "node:fs/promises";

/**
 * Small shared HTTP helpers for outbound calls to providers & Kavita.
 */

export interface HttpResponse {
  status: number;
  /** The parsed JSON body (raw text when it is not JSON), unchecked: callers narrow it with a guard. */
  data: unknown;
  /** Response headers (exposed so retry wrappers can read Retry-After). */
  headers?: Headers;
}

export interface FetchJsonOptions {
  /**
   * Return non-2xx responses instead of throwing. Callers that build their own
   * status-specific errors (Kavita client, metadata providers, the nhentai 429
   * retry loop) opt in explicitly; everyone else gets a thrown Error so HTTP
   * failures cannot be silently ignored.
   */
  raw?: boolean;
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

export async function fetchJson(
  url: string,
  init: RequestInit = {},
  timeoutMs = 15_000,
  opts: FetchJsonOptions = {}
): Promise<HttpResponse> {
  init.signal?.throwIfAborted();
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const res = await fetch(url, {
    ...init,
    signal: init.signal
      ? AbortSignal.any([timeoutSignal, init.signal])
      : timeoutSignal,
    redirect: "follow",
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = text;
  }
  if (!res.ok && !opts.raw) {
    // Strip the query string from the display URL — some endpoints carry
    // credentials in it.
    throw new Error(`HTTP ${res.status} from ${url.split("?")[0]}`);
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
    void res.body?.cancel().catch(() => undefined);
    throw new SizeCapError();
  }
  // Test doubles and some fetch polyfills hand back a body without a reader.
  const body = res.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    let received = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const value: unknown = chunk.value;
      if (value instanceof Uint8Array) {
        received += value.byteLength;
        if (received > maxBytes) {
          void reader.cancel?.().catch(() => undefined);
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
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new SizeCapError();
  return buf;
}

export async function fetchBuffer(
  url: string,
  init: RequestInit = {},
  timeoutMs = 30_000
): Promise<Buffer> {
  init.signal?.throwIfAborted();
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const res = await fetch(url, {
    ...init,
    signal: init.signal
      ? AbortSignal.any([timeoutSignal, init.signal])
      : timeoutSignal,
    redirect: "follow",
  });
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    throw new HttpStatusError(
      `Download failed: HTTP ${res.status}`,
      res.status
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
      const reason: unknown = signal?.reason;
      reject(
        reason instanceof Error
          ? reason
          : new Error(typeof reason === "string" && reason ? reason : "Aborted")
      );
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

function retryAfterFromHeaders(headers: Headers | undefined): number | null {
  return parseRetryAfterMs(headers, 15_000);
}

/**
 * fetchJson with retry on transient upstream failures: HTTP 429/502/503/504 and
 * network errors. Honors Retry-After when present, otherwise exponential
 * backoff. Non-retryable failures and exhausted attempts behave exactly like
 * fetchJson (throw unless opts.raw).
 */
export async function fetchJsonRetry(
  url: string,
  init: RequestInit = {},
  timeoutMs = 15_000,
  opts: FetchJsonOptions = {},
  attempts = 3
): Promise<HttpResponse> {
  for (let attempt = 1; ; attempt++) {
    let res: HttpResponse;
    try {
      // raw:true so 429/5xx statuses reach the retry check instead of throwing.
      res = await fetchJson(url, init, timeoutMs, { ...opts, raw: true });
    } catch (e) {
      init.signal?.throwIfAborted();
      if (attempt >= attempts) throw e;
      await sleep(
        Math.min(500 * 2 ** (attempt - 1), 4000),
        init.signal ?? undefined
      );
      continue;
    }
    if (RETRYABLE_STATUS[res.status] && attempt < attempts) {
      await sleep(
        retryAfterFromHeaders(res.headers) ??
          Math.min(500 * 2 ** (attempt - 1), 4000),
        init.signal ?? undefined
      );
      continue;
    }
    if (!(res.status >= 200 && res.status < 300) && !opts.raw) {
      throw new Error(`HTTP ${res.status} from ${url.split("?")[0]}`);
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
  let fh: fsp.FileHandle | null = null;
  let closed = false;
  const openFile = async (): Promise<fsp.FileHandle> => {
    fh = await fsp.open(partPath, "w");
    return fh;
  };
  const closeFile = async (): Promise<void> => {
    if (closed || !fh) return;
    closed = true;
    await fh.close();
  };
  const controller = new AbortController();
  const signal = init.signal
    ? AbortSignal.any([controller.signal, init.signal])
    : controller.signal;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // Restart the idle window in place instead of allocating a timer per chunk.
  const armTimer = (): void => {
    timer.refresh();
  };
  let reader: {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel?: () => Promise<unknown>;
  } | null = null;
  try {
    signal.throwIfAborted();
    const res = await fetch(url, { ...init, signal, redirect: "follow" });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {}); // free the socket for reuse
      throw new HttpStatusError(
        `Download failed: HTTP ${res.status}`,
        res.status,
        parseRetryAfterMs(res.headers, 60_000)
      );
    }
    armTimer(); // headers received — start the idle window for the body
    if (opts.rejectHtml) {
      const mediaType = (res.headers.get("content-type") ?? "")
        .split(";")[0]
        .trim()
        .toLowerCase();
      if (mediaType === "text/html" || mediaType === "application/xhtml+xml") {
        void res.body?.cancel().catch(() => {});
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

    // Test doubles and some fetch polyfills hand back a body without a reader.
    const body = res.body;
    if (!body || typeof body.getReader !== "function") {
      const buf = Buffer.from(await res.arrayBuffer());
      signal.throwIfAborted();
      if (buf.length === 0) throw new Error("Empty response body (0 bytes)");
      if (totalBytes !== null && !hasEncoding && buf.length < totalBytes) {
        throw new Error(
          `Incomplete download: received ${buf.length} of ${totalBytes} bytes`
        );
      }
      await (await openFile()).write(buf);
      handlers.onProgress?.(buf.length, totalBytes ?? buf.length);
      await closeFile();
      await fsp.rename(partPath, destPath);
      return buf.length;
    }

    reader = body.getReader();
    const file = await openFile();
    // Coalesce small network chunks into ~256 KiB writes. Everything pending
    // is flushed before the size checks and close; on any failure the .part
    // file is deleted, so unflushed bytes never need to reach disk.
    let pending: Uint8Array[] = [];
    let pendingBytes = 0;
    const flush = async (): Promise<void> => {
      if (!pendingBytes) return;
      const batch =
        pending.length === 1
          ? pending[0]
          : Buffer.concat(pending, pendingBytes);
      pending = [];
      pendingBytes = 0;
      await file.write(batch);
    };
    let written = 0;
    for (;;) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      const value: unknown = chunk.value;
      if (value instanceof Uint8Array) {
        armTimer(); // bytes arrived — reset the idle window
        pending.push(value);
        pendingBytes += value.byteLength;
        written += value.byteLength;
        if (pendingBytes >= STREAM_WRITE_COALESCE_BYTES) await flush();
        handlers.onProgress?.(written, totalBytes);
      }
    }
    await flush();
    if (written === 0) throw new Error("Empty response body (0 bytes)");
    if (totalBytes !== null && !hasEncoding && written < totalBytes) {
      throw new Error(
        `Incomplete download: received ${written} of ${totalBytes} bytes`
      );
    }
    await closeFile();
    await fsp.rename(partPath, destPath);
    return written;
  } catch (e) {
    await reader?.cancel?.().catch(() => {});
    if (fh) {
      await closeFile().catch(() => {});
      await fsp.unlink(partPath).catch(() => {});
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Target size of coalesced writes while streaming a body to disk. */
const STREAM_WRITE_COALESCE_BYTES = 256 * 1024;
