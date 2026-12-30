/**
 * Bounded E-Hentai family HTTP client, shared by account tests, search,
 * metadata, page resolution, previews, and downloads.
 *
 * Security properties:
 * - Forum/session cookies are sent only to the exact authorized family site;
 *   never to the metadata API host, thumbnail/CDN hosts, or image hosts.
 * - Redirects are followed manually; every hop is re-validated against the
 *   lane's host policy and credentials are rebuilt per target, never
 *   forwarded cross-host.
 * - Image byte transfers validate DNS results and pin the connection to a
 *   validated address (core https), so a validate-then-refetch DNS-rebinding
 *   gap cannot reach private ranges.
 * - Responses are classified, not trusted: HTTP 200 denial/placeholder/quota
 *   pages are rejected by marker and content-type checks, never published as
 *   content.
 *
 * The client takes a session explicitly; it never reads stored credentials
 * itself, so draft sessions can be tested without saving.
 */

import dns from "node:dns";
import type http from "node:http";
import https from "node:https";
import fs from "node:fs/promises";
import net from "node:net";
import { addAbortSignal } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";

const ehentaiHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 16,
  maxFreeSockets: 8,
});
import {
  getEhentaiGate,
  RequestAbortedError,
  type GateLane,
} from "./ehentaiGate.js";
import { BufferedWriter } from "../lib/bufferedWriter.js";
import {
  BROWSER_USER_AGENT,
  MAX_DOWNLOAD_RETRY_DELAY_MS,
  parseRetryAfterMs,
} from "../lib/http.js";
import { ehentaiHost, type EhentaiSite } from "../contracts/doujin.js";
import { ProviderLookupCache } from "../providers/lookupCache.js";
import type { EhentaiSessionInput } from "../contracts/ehentai.js";

/** Static (non-viewer) image hosts owned by the E-Hentai family. Any other
 *  image host is only the one a viewer page named. */
const STATIC_IMAGE_HOSTS = new Set([
  "ehgt.org",
  "t1.e-hentai.org",
  "t2.e-hentai.org",
  "t3.e-hentai.org",
  "ehgt.e-hentai.org",
  "i0.hathost.com",
  "i1.hathost.com",
  "i2.hathost.com",
  "i3.hathost.com",
  "i4.hathost.com",
  "i5.hathost.com",
  "i6.hathost.com",
  "i7.hathost.com",
]);
const API_HOST = "api.e-hentai.org";
const MAX_REDIRECTS = 5;
const HTML_BODY_CAP = 2 * 1024 * 1024;
const API_BODY_CAP = 4 * 1024 * 1024;
const IMAGE_BODY_CAP = 64 * 1024 * 1024;

export type EhentaiFailureKind =
  | "quota" // image/gallery quota exhausted (HTTP 509 class)
  | "denied" // access denied (invalid session, no ExHentai right, denial page)
  | "unavailable" // upstream unreachable or unexpected response
  | "rate-limited" // 429 / paced out
  | "banned" // the address is temporarily banned (a notice in place of the page)
  | "blocked" // SSRF/redirect policy rejected the target
  | "parse" // unexpected response shape
  | "timeout";

/** Typed upstream failure. The message is safe to surface to the user: no
 *  cookies, query strings, or upstream bodies. */
export class EhentaiUpstreamError extends Error {
  public readonly kind: EhentaiFailureKind;
  public readonly status: number | null;
  public readonly retryAfterMs: number | null;

  constructor(
    message: string,
    kind: EhentaiFailureKind,
    status: number | null = null,
    retryAfterMs: number | null = null
  ) {
    super(message);
    this.name = "EhentaiUpstreamError";
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

// ---------------- cookie scoping ----------------

/** The exact Cookie header for one family host. The metadata API and image
 *  hosts never receive forum cookies. */
export function buildEhentaiCookies(
  session: EhentaiSessionInput,
  site: EhentaiSite
): string {
  const pairs = [
    `ipb_member_id=${session.ipb_member_id}`,
    `ipb_pass_hash=${session.ipb_pass_hash}`,
  ];
  if (site === "exhentai" && session.igneous)
    pairs.push(`igneous=${session.igneous}`);
  return pairs.join("; ");
}

// ---------------- SSRF / address validation ----------------

/** Addresses no E-Hentai host may resolve to. IPv4 ranges also match their
 *  IPv6-mapped form. */
const reservedAddresses = new net.BlockList();
for (const range of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "::/127",
  "fc00::/7",
  "fe80::/10",
  "ff00::/8",
]) {
  const [address, bits] = range.split("/");
  reservedAddresses.addSubnet(
    address,
    Number(bits),
    net.isIPv6(address) ? "ipv6" : "ipv4"
  );
}

/** True when an address is public internet space. Private, loopback,
 *  link-local (incl. cloud metadata), CGNAT, and unspecified are rejected. */
export function isPublicAddress(ip: string): boolean {
  const family = net.isIP(ip);
  return (
    family !== 0 && !reservedAddresses.check(ip, family === 6 ? "ipv6" : "ipv4")
  );
}

/** Pinned addresses, reused briefly across requests. Only a fully validated
 *  answer is cached, and the cached value is the exact address the connection
 *  is pinned to, so reuse never skips the public-address check, and rebinding
 *  within the window cannot redirect a pinned connection. */
const pinnedAddresses = new ProviderLookupCache<string>({
  ttlMs: 30_000,
  maxEntries: 64,
});

/** Resolve + validate a hostname once, returning a pinned public address.
 *  Every returned address must be public; the first is pinned for the
 *  connection. Concurrent callers for one hostname share the resolution in
 *  flight, and its outcome. */
function resolvePinnedAddress(hostname: string): Promise<string> {
  return pinnedAddresses.getOrLoad(hostname.toLowerCase(), () =>
    lookupPinnedAddress(hostname)
  );
}

function lookupPinnedAddress(hostname: string): Promise<string> {
  return new Promise((resolve, reject) => {
    dns.lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) {
        reject(
          new EhentaiUpstreamError(
            "Could not resolve the E-Hentai image host.",
            "unavailable"
          )
        );
        return;
      }
      if (!addresses.length) {
        reject(
          new EhentaiUpstreamError(
            "The E-Hentai image host has no addresses.",
            "unavailable"
          )
        );
        return;
      }
      if (addresses.some((a) => !isPublicAddress(a.address))) {
        reject(
          new EhentaiUpstreamError(
            "Blocked: E-Hentai image host resolved to a private or reserved address.",
            "blocked"
          )
        );
        return;
      }
      resolve(addresses[0].address);
    });
  });
}

/** Coalesce streamed body chunks into writes of about this size. */
const WRITE_COALESCE_BYTES = 256 * 1024;
/** Bytes of the body head kept in memory for magic-byte validation. */
const SNIFF_BYTES = 16;

// ---------------- pinned HTTPS request ----------------

interface PinnedRequest<T> {
  url: string;
  /** The host policy. Runs before every hop. */
  isAllowed: (target: URL) => boolean;
  headers: Record<string, string>;
  /** Makes the request a POST, whose redirects are refused, not followed. */
  body?: string;
  signal?: AbortSignal;
  timeoutMs: number;
  /** Read a 2xx answer. `extend` restarts the time limit. */
  read: (
    res: http.IncomingMessage,
    context: { url: string; signal: AbortSignal; extend: () => void }
  ) => Promise<T>;
}

/** The failure an answer outside 2xx stands for. */
function statusError(
  res: http.IncomingMessage,
  isPost: boolean
): EhentaiUpstreamError {
  const status = res.statusCode ?? 0;
  let kind: EhentaiFailureKind = "unavailable";
  if (status === 429) kind = "rate-limited";
  // The metadata API is anonymous: a refusal there says nothing about the
  // session or its quota.
  else if (!isPost && status === 509) kind = "quota";
  else if (!isPost && (status === 401 || status === 403)) kind = "denied";
  return new EhentaiUpstreamError(
    `E-Hentai returned HTTP ${status}.`,
    kind,
    status,
    parseRetryAfterMs(res.headers, MAX_DOWNLOAD_RETRY_DELAY_MS)
  );
}

/** One HTTPS request over a pinned, DNS-validated address: what `read` made
 *  of the answer, or the address it redirects to. */
async function requestHop<T>(
  target: URL,
  { headers, body, signal: cancel, timeoutMs, read }: PinnedRequest<T>
): Promise<{ value: T } | { redirect: string }> {
  const host = await resolvePinnedAddress(target.hostname);
  if (cancel?.aborted) throw new RequestAbortedError();
  const stop = new AbortController();
  const timeout = setTimeout(
    () =>
      stop.abort(
        new EhentaiUpstreamError("E-Hentai request timed out.", "timeout")
      ),
    timeoutMs
  );
  const signal = AbortSignal.any([stop.signal, ...(cancel ? [cancel] : [])]);
  try {
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = https.request(
        {
          host,
          servername: target.hostname,
          port: Number(target.port || 443),
          agent: ehentaiHttpsAgent,
          method: body === undefined ? "GET" : "POST",
          path: `${target.pathname}${target.search}`,
          headers: { ...headers, Host: target.host },
          signal,
        },
        resolve
      );
      req.on("error", () =>
        reject(
          new EhentaiUpstreamError("E-Hentai connection failed.", "unavailable")
        )
      );
      req.end(body);
    });
    addAbortSignal(signal, res);
    const status = res.statusCode ?? 0;
    const { location } = res.headers;
    if (status >= 300 && status < 400 && location && body === undefined) {
      res.resume();
      return { redirect: location };
    }
    if (status < 200 || status >= 300)
      throw statusError(res, body !== undefined);
    const value = await read(res, {
      url: target.toString(),
      signal,
      extend: () => timeout.refresh(),
    });
    return { value };
  } catch (error) {
    if (cancel?.aborted) throw new RequestAbortedError();
    if (stop.signal.aborted) throw stop.signal.reason;
    stop.abort();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

/** Pinned HTTPS request with manual redirects. */
async function pinnedRequest<T>(request: PinnedRequest<T>): Promise<T> {
  let target = new URL(request.url);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    if (
      target.protocol !== "https:" ||
      target.username ||
      target.password ||
      !request.isAllowed(target)
    )
      throw new EhentaiUpstreamError(
        "Blocked: the target is not an authorized E-Hentai address.",
        "blocked"
      );
    const answer = await requestHop(target, request);
    if ("value" in answer) return answer.value;
    // The header is the host's to write, so it may not be an address.
    const next = URL.parse(answer.redirect, target);
    if (!next)
      throw new EhentaiUpstreamError(
        "Blocked: the E-Hentai host sent a redirect that is not an address.",
        "blocked"
      );
    target = next;
  }
  throw new EhentaiUpstreamError(
    "Too many redirects from the E-Hentai host.",
    "blocked"
  );
}

/** Pass a body through until more than `maxBytes` of it have arrived. */
async function* capped(
  source: AsyncIterable<Buffer>,
  maxBytes: number
): AsyncGenerator<Buffer> {
  let received = 0;
  for await (const chunk of source) {
    received += chunk.byteLength;
    if (received > maxBytes)
      throw new EhentaiUpstreamError(
        "E-Hentai response exceeded the size limit.",
        "unavailable"
      );
    yield chunk;
  }
}

/** Read a whole decoded body into memory. */
async function readCapped(
  res: http.IncomingMessage,
  maxBytes: number
): Promise<Buffer> {
  const encoding = (res.headers["content-encoding"] ?? "").toLowerCase().trim();
  const chunks: Buffer[] = [];
  const collect = async (source: AsyncIterable<Buffer>): Promise<void> => {
    for await (const chunk of capped(source, maxBytes)) chunks.push(chunk);
  };
  try {
    if (/^(?:x-)?gzip$|^deflate$/.test(encoding))
      await pipeline(
        res,
        encoding === "deflate" ? zlib.createInflate() : zlib.createGunzip(),
        collect
      );
    else await pipeline(res, collect);
  } catch (error) {
    if (error instanceof EhentaiUpstreamError) throw error;
    throw new EhentaiUpstreamError("E-Hentai connection error.", "unavailable");
  }
  return Buffer.concat(chunks);
}

// ---------------- lane-scoped fetch with gate + cookies ----------------

interface EhentaiTextResponse {
  finalUrl: string;
  body: string;
}

export interface EhentaiFetchOptions {
  /** Which family host is authorized (cookies go only here). */
  site: EhentaiSite;
  session: EhentaiSessionInput;
  signal?: AbortSignal;
  /** Extra per-hop headers (e.g. Referer) — never use this to send cookies. */
  headers?: Record<string, string>;
  /** A page someone is looking at (see `GateLane.acquire`). */
  preview?: boolean;
}

/** Run one request on a lane of the pacing gate, which waits out the cooldown
 *  a rate-limited answer asks for. */
async function withLane<T>(
  lane: GateLane,
  options: { signal?: AbortSignal; preview?: boolean },
  run: () => Promise<T>
): Promise<T> {
  const release = await lane.acquire(options.signal, options);
  try {
    return await run();
  } catch (error) {
    if (
      error instanceof EhentaiUpstreamError &&
      error.kind === "rate-limited"
    ) {
      const cooldownMs = error.retryAfterMs ?? lane.minGapMs * 5;
      if (cooldownMs > 0) lane.setCooldown(Date.now() + cooldownMs);
    }
    throw error;
  } finally {
    release();
  }
}

const readText =
  (maxBytes: number): PinnedRequest<EhentaiTextResponse>["read"] =>
  async (res, { url }) => ({
    finalUrl: url,
    body: (await readCapped(res, maxBytes)).toString("utf8"),
  });

/** Fetch a family-host page through the pacing gate. The target, and every
 *  redirect, must stay on the authorized family host: cookies go nowhere
 *  else. */
export function ehentaiFetchText(
  url: string,
  options: EhentaiFetchOptions
): Promise<EhentaiTextResponse> {
  const origin = `https://${ehentaiHost(options.site)}`;
  return withLane(getEhentaiGate().html, options, () =>
    pinnedRequest({
      url,
      isAllowed: (target) => target.origin === origin,
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept:
          "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
        "Accept-Encoding": "gzip, deflate",
        "Accept-Language": "en-US,en;q=0.8",
        ...options.headers,
        Cookie: buildEhentaiCookies(options.session, options.site),
      },
      signal: options.signal,
      timeoutMs: 30_000,
      read: readText(HTML_BODY_CAP),
    })
  );
}

/** POST JSON to one host's `api.php`. */
function postApi(
  origin: string,
  payload: object,
  options: Pick<
    PinnedRequest<EhentaiTextResponse>,
    "headers" | "signal" | "timeoutMs"
  >
): Promise<EhentaiTextResponse> {
  const body = JSON.stringify(payload);
  return pinnedRequest({
    ...options,
    url: `${origin}/api.php`,
    isAllowed: (target) => target.origin === origin,
    headers: {
      "Accept-Encoding": "gzip, deflate",
      "User-Agent": BROWSER_USER_AGENT,
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(body)),
      ...options.headers,
    },
    body,
    read: readText(API_BODY_CAP),
  });
}

/** POST JSON to the E-Hentai metadata API (no session cookies). */
export function ehentaiApiPost(
  payload: { method: "gdata"; gidlist: Array<[number, string]>; namespace: 1 },
  options: { signal?: AbortSignal } = {}
): Promise<EhentaiTextResponse> {
  return withLane(getEhentaiGate().api, options, () =>
    postApi(`https://${API_HOST}`, payload, {
      headers: {},
      signal: options.signal,
      timeoutMs: 30_000,
    })
  );
}

/** Native tag completion stays on the selected family host, with scoped cookies. */
export async function ehentaiTagSuggestions(
  text: string,
  options: EhentaiFetchOptions & { maxWaitMs: number }
): Promise<EhentaiTextResponse> {
  const { api } = getEhentaiGate();
  if (api.estimatedWaitMs() > options.maxWaitMs) {
    throw new EhentaiUpstreamError(
      "E-Hentai tag suggestions skipped while lane is busy.",
      "rate-limited"
    );
  }
  const origin = `https://${ehentaiHost(options.site)}`;
  return withLane(api, options, () =>
    postApi(
      origin,
      { method: "tagsuggest", text },
      {
        headers: {
          Cookie: buildEhentaiCookies(options.session, options.site),
          Referer: `${origin}/`,
        },
        signal: options.signal,
        timeoutMs: 15_000,
      }
    )
  );
}

// ---------------- image response validation ----------------

export type ImageFormat = "jpg" | "png" | "gif" | "webp";

export const IMAGE_CONTENT_TYPES: Record<ImageFormat, string> = {
  jpg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
};

/** Detect the real image format from magic bytes. */
export function detectImageFormat(head: Buffer): ImageFormat | null {
  if (head.length < 12) return null;
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpg";
  if (
    head[0] === 0x89 &&
    head[1] === 0x50 &&
    head[2] === 0x4e &&
    head[3] === 0x47
  )
    return "png";
  if (
    head[0] === 0x47 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x38
  )
    return "gif";
  if (
    head[0] === 0x52 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x46 &&
    head[8] === 0x57 &&
    head[9] === 0x45 &&
    head[10] === 0x42 &&
    head[11] === 0x50
  )
    return "webp";
  return null;
}

const MIN_IMAGE_BYTES = 1024;

/**
 * Validate an image by its leading bytes and total size before its final name
 * is published. Rejects HTML/login pages, empty bodies, and sub-threshold
 * placeholders even on HTTP 200. Returns the detected format (drives the
 * persisted page extension).
 */
export function validateImageHead(
  head: Buffer,
  size: number,
  contentType: string | null
): ImageFormat {
  if (size < MIN_IMAGE_BYTES) {
    throw new EhentaiUpstreamError(
      "Rejected: E-Hentai returned an empty or placeholder image.",
      "denied"
    );
  }
  const format = detectImageFormat(head.subarray(0, SNIFF_BYTES));
  if (!format) {
    // Some content types carry real data without a sniffable head;
    // trust an explicit image/* content type only.
    const declared = (contentType ?? "").split(";")[0].trim().toLowerCase();
    if (declared.startsWith("image/")) {
      return declared.includes("jpeg")
        ? "jpg"
        : declared.includes("png")
          ? "png"
          : declared.includes("gif")
            ? "gif"
            : "webp";
    }
    throw new EhentaiUpstreamError(
      "Rejected: E-Hentai response is not a supported image.",
      "parse"
    );
  }
  return format;
}

/** The length the host declared for an unencoded body, when it says one. */
function declaredLength(res: http.IncomingMessage): number | null {
  const length = Number(res.headers["content-length"]);
  return length > 0 && !res.headers["content-encoding"] ? length : null;
}

/** Refuse an image body that is empty, cut short or not an image. */
function checkImageBody(
  res: http.IncomingMessage,
  head: Buffer,
  received: number
): ImageFormat {
  if (received === 0)
    throw new EhentaiUpstreamError(
      "E-Hentai returned an empty image body.",
      "unavailable"
    );
  const expected = declaredLength(res);
  if (expected !== null && received < expected)
    throw new EhentaiUpstreamError(
      `Incomplete download: received ${received} of ${expected} bytes from E-Hentai.`,
      "unavailable"
    );
  return validateImageHead(head, received, res.headers["content-type"] ?? null);
}

/** Fetch an image named by an authorized viewer page. Every hop must stay on
 *  that image's own origin, port included, or go to a static family host. */
function fetchImage<T>(
  url: string,
  options: { referer: string; signal?: AbortSignal },
  read: PinnedRequest<T>["read"]
): Promise<T> {
  const { origin } = new URL(url);
  return pinnedRequest({
    url,
    isAllowed: (target) =>
      target.origin === origin ||
      (!target.port && STATIC_IMAGE_HOSTS.has(target.hostname)),
    // No cookies for image hosts; the Referer identifies the gallery page.
    headers: {
      "User-Agent": BROWSER_USER_AGENT,
      Referer: options.referer,
      Accept: "image/avif,image/webp,image/*;q=0.8",
    },
    signal: options.signal,
    timeoutMs: 60_000,
    read,
  });
}

/** Stream one viewer image to a file through the image pacing gate. The body
 *  goes to `<destPath>.part`, is checked there, and only then renamed; a
 *  failure leaves no `.part` file behind. */
export function fetchEhentaiImage(
  url: string,
  options: {
    referer: string;
    destPath: string;
    signal?: AbortSignal;
    onAttemptStart?: () => void;
    onBytes?: (receivedBytes: number, totalBytes: number | null) => void;
  }
): Promise<{ format: ImageFormat; bytes: number }> {
  const { destPath } = options;
  const partPath = `${destPath}.part`;
  return withLane(getEhentaiGate().image, { signal: options.signal }, () =>
    fetchImage(url, options, async (res, { signal, extend }) => {
      // A slow large image is fine while its bytes keep arriving.
      extend();
      options.onAttemptStart?.();
      const totalBytes = declaredLength(res);
      let head = Buffer.alloc(0);
      try {
        const file = await fs.open(partPath, "w");
        const writer = new BufferedWriter(file, partPath, WRITE_COALESCE_BYTES);
        try {
          for await (const chunk of capped(res, IMAGE_BODY_CAP)) {
            extend();
            if (head.length < SNIFF_BYTES)
              head = Buffer.concat([head, chunk]).subarray(0, SNIFF_BYTES);
            await writer.write(chunk);
            options.onBytes?.(writer.offset, totalBytes);
          }
          await writer.flush();
        } finally {
          await file.close();
        }
        signal.throwIfAborted();
        const format = checkImageBody(res, head, writer.offset);
        await fs.rename(partPath, destPath);
        return { format, bytes: writer.offset };
      } catch (error) {
        await fs.rm(partPath, { force: true }).catch(() => undefined);
        throw error;
      }
    })
  );
}

/**
 * In-memory variant of {@link fetchEhentaiImage} for small previews: the
 * capped body is returned as a Buffer instead of being staged through a temp
 * file and read back.
 */
export function fetchEhentaiImageBuffer(
  url: string,
  options: { referer: string; maxBytes: number; signal?: AbortSignal }
): Promise<{ format: ImageFormat; buf: Buffer }> {
  return withLane(
    getEhentaiGate().image,
    { signal: options.signal, preview: true },
    () =>
      fetchImage(url, options, async (res) => {
        const buf = await readCapped(res, options.maxBytes);
        return { format: checkImageBody(res, buf, buf.length), buf };
      })
  );
}

// ---------------- access classification ----------------

/** Positive marker of a genuine member-only page (the favorites-management
 *  UI) — required to claim verified access. The public front page is
 *  identical for guests and members, so an HTTP 200 or a public gallery
 *  list must never count as verified; on member pages guests are
 *  redirected to /login.php instead. */
const FAVORITES_PAGE_MARKER = "update_fav_action";
/** ExHentai denial markers (access refused despite a 200). */
const EXHENTAI_DENIED_MARKERS = [
  "not authorized",
  "do not have access",
  "no access to",
  "exhentai is only available",
  "you are not allowed",
];
/** Age/content gate markers. */
const CONTENT_WARNING_MARKERS = [
  "content warning",
  "adult content",
  "not 18",
  "age verification",
];

export interface EhentaiAccessEvidence {
  state:
    | "verified"
    | "denied"
    | "content-warning"
    | "unavailable"
    | "quota-limited"
    | "rate-limited"
    | "untested";
  message?: string;
}

/** Classify a successfully fetched family page as access evidence. A positive marker is
 *  required for 'verified'; HTTP success alone never verifies. */
export function classifyAccessEvidence(
  site: EhentaiSite,
  response: { finalUrl: string; body: string }
): EhentaiAccessEvidence {
  const bodyLower = response.body.toLowerCase();
  const memberPage = bodyLower.includes(FAVORITES_PAGE_MARKER);

  // Guests hitting a member page land on the login form.
  if (new URL(response.finalUrl).pathname === "/login.php") {
    return {
      state: "denied",
      message:
        "The session did not authenticate. Re-copy the cookies from a logged-in browser.",
    };
  }
  if (
    CONTENT_WARNING_MARKERS.some((m) => bodyLower.includes(m)) &&
    !memberPage
  ) {
    return {
      state: "content-warning",
      message:
        "The site returned a content/age gate. Confirm the gate in your browser with this account, then test again.",
    };
  }
  // A real member page means the site authenticated this session; nothing
  // weaker counts (the public front page is indistinguishable for guests).
  if (memberPage) {
    return { state: "verified" };
  }
  if (EXHENTAI_DENIED_MARKERS.some((m) => bodyLower.includes(m))) {
    return {
      state: "denied",
      message:
        site === "exhentai"
          ? "The account is authenticated but does not have ExHentai access."
          : "Access was denied by the site.",
    };
  }
  // ExHentai answers 200 with an empty body when the session lacks ExHentai
  // access (observed live against the site).
  if (site === "exhentai" && response.body.length === 0) {
    return {
      state: "denied",
      message:
        "ExHentai did not serve a member page for this session. Accounts without ExHentai access are expected to see this; if your account has access, re-copy the cookies.",
    };
  }
  return {
    state: "unavailable",
    message:
      "The site returned an unexpected response. Try again later or verify the account manually in a browser.",
  };
}

export interface EhentaiAccessTestResult {
  eHentai: EhentaiAccessEvidence;
  exHentai: EhentaiAccessEvidence;
  testedAt: string;
}

/**
 * Verify a session against both family sites without downloading gallery
 * images: one member-page request per site (favorites.php — guests are
 * redirected to the login form there, so only an authenticated session
 * receives a member page; the public front page would look identical for
 * guests and members). Testing a draft does not save it. Results are
 * evidence with a timestamp, not permanent authorization.
 */
export async function testEhentaiAccess(
  session: EhentaiSessionInput,
  options: { signal?: AbortSignal } = {}
): Promise<EhentaiAccessTestResult> {
  const testedAt = new Date().toISOString();
  const checkSite = async (
    site: EhentaiSite
  ): Promise<EhentaiAccessEvidence> => {
    try {
      const response = await ehentaiFetchText(
        `https://${ehentaiHost(site)}/favorites.php`,
        { site, session, signal: options.signal }
      );
      return classifyAccessEvidence(site, response);
    } catch (error) {
      if (error instanceof RequestAbortedError) throw error;
      if (error instanceof EhentaiUpstreamError) {
        const mapped: Record<
          EhentaiFailureKind,
          EhentaiAccessEvidence["state"]
        > = {
          quota: "quota-limited",
          denied: "denied",
          unavailable: "unavailable",
          "rate-limited": "rate-limited",
          banned: "rate-limited",
          blocked: "unavailable",
          parse: "unavailable",
          timeout: "unavailable",
        };
        return { state: mapped[error.kind], message: error.message };
      }
      return {
        state: "unavailable",
        message: "The E-Hentai host could not be reached.",
      };
    }
  };
  // Sequential: the shared html lane already paces them, and a failed
  // session must not be hammered on both hosts in parallel.
  const eHentai = await checkSite("e-hentai");
  const exHentai = await checkSite("exhentai");
  return { eHentai, exHentai, testedAt };
}
