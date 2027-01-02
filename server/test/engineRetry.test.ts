import "./helpers/dataDir.js";
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyDownloadError,
  errorRetryAfterMs,
  isRouteRefreshableError,
  isTransientError,
  retryTransient,
} from "../src/downloader/requests.js";
import {
  DownloadPausedError,
  DownloadShutdownError,
} from "../src/downloader/runtime.js";
import { EhentaiUpstreamError } from "../src/downloader/ehentaiClient.js";
import { RequestAbortedError } from "../src/downloader/ehentaiGate.js";
import { HttpStatusError } from "../src/lib/http.js";

const { doujinProviders } = await import("../src/downloader/providers.js");
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("retryTransient retries transient failures until one succeeds", async () => {
  let calls = 0;
  const result = await retryTransient(async () => {
    calls++;
    if (calls < 3) throw new Error("Download failed: HTTP 503");
    return "ok";
  }, [1, 2, 3]);
  assert.equal(result, "ok");
  assert.equal(calls, 3);
});

test("retryTransient does not retry non-transient failures", async () => {
  let calls = 0;
  await assert.rejects(
    retryTransient(async () => {
      calls++;
      throw new Error("Download failed: HTTP 404");
    }, [1, 1, 1]),
    /404/
  );
  assert.equal(calls, 1);
});

test("retryTransient rethrows the last error after exhausting attempts", async () => {
  let calls = 0;
  await assert.rejects(
    retryTransient(async () => {
      calls++;
      throw new Error(`Download failed: HTTP 503 (attempt ${calls})`);
    }, [1, 1]),
    /attempt 3/
  );
  assert.equal(calls, 3);
});

const http = (status: number) =>
  new HttpStatusError(`Download failed: HTTP ${status}`, status);
const eh = (
  code: ConstructorParameters<typeof EhentaiUpstreamError>[1],
  status?: number
) => new EhentaiUpstreamError(code, code, status);

test("only failures that can pass on their own are retried", () => {
  for (const [error, transient] of [
    [new DownloadPausedError(), false],
    [new DownloadShutdownError(), false],
    [new RequestAbortedError(), false],
    [new Error("Cancelled by user"), false],
    [eh("quota", 509), false],
    [eh("denied", 403), false],
    [eh("blocked"), false],
    // A ban lasts longer than any retry waits.
    [eh("banned"), false],
    [new Error("Download failed: HTTP 404"), false],
    [new Error("No download directory configured."), false],
    ["not an error object", false],
    [eh("rate-limited", 429), true],
    [http(503), true],
    // Without a status property, the message decides.
    [new Error("Download failed: HTTP 503"), true],
    [new Error("Download failed: HTTP 502"), true],
    [new Error("Download failed: HTTP 429"), true],
    [new Error("Incomplete download: received 10 of 20 bytes"), true],
    [new Error("Empty response body (0 bytes)"), true],
    [new Error("Request timed out"), true],
    [new Error("Request timeout after 30s"), true],
    [new Error("connect ECONNREFUSED 1.2.3.4"), true],
    [new Error("fetch failed"), true],
    [new Error("socket hang up"), true],
  ] as const)
    assert.equal(isTransientError(error), transient, String(error));
});

test("only a page address that went stale is worth resolving again", () => {
  for (const [error, refreshable] of [
    [http(404), true],
    [http(410), true],
    [new Error("unexpected HTML response (text/html)"), true],
    [http(403), false],
    [eh("quota", 509), false],
    [eh("banned"), false],
  ] as const)
    assert.equal(isRouteRefreshableError(error), refreshable, String(error));
});

const page = (status: number, file: string) =>
  new Error(`HTTP ${status} from https://ltn.example.test/${file}.js`);

test("a failure is classified by the status it states, not by digits in an id or address", () => {
  for (const [error, code] of [
    [eh("quota", 509), "quota"],
    [eh("denied", 403), "access-denied"],
    [eh("rate-limited", 429), "rate-limit"],
    [eh("banned"), "rate-limit"],
    [new Error("HTTP 509 quota exhausted"), "quota"],
    [new Error("ENOSPC: no space left on device"), "disk-full"],
    [new Error("EDQUOT: disk quota exceeded"), "disk-full"],
    // The gallery was removed: its id holds the digits of a refusal.
    [page(404, "galleries/3403129"), "download-failed"],
    [
      new Error("Could not find any images for Hitomi gallery 3429017."),
      "download-failed",
    ],
    [page(503, "galleries/1509222"), "upstream"],
    [page(500, "galleries/2401766"), "upstream"],
    // A stated status still decides.
    [new HttpStatusError("Gallery 403", 429), "rate-limit"],
    [page(404, "403"), "download-failed"],
    [page(401, "galleries/12"), "access-denied"],
    [new Error("nHentai gallery fetch failed (HTTP 403)"), "access-denied"],
    [http(429), "rate-limit"],
    [new Error("Hitomi range request failed (HTTP 509)"), "quota"],
    [new Error("Too many requests, slow down"), "rate-limit"],
    [new Error("The API key was rejected"), "access-denied"],
  ] as const)
    assert.equal(classifyDownloadError(error), code, error.message);
});

test("Hitomi gallery script failures carry the source's retry delay", async () => {
  globalThis.fetch = async () =>
    new Response(null, { status: 429, headers: { "retry-after": "240" } });
  await assert.rejects(
    doujinProviders.hitomi.getGallery("123456"),
    (error: unknown) => {
      assert.equal(errorRetryAfterMs(error), 240_000);
      return true;
    }
  );
});
