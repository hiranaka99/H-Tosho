import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, mock, test } from "node:test";
import {
  configureOutboundHttpDispatcher,
  fetchBuffer,
  fetchJson,
  fetchToFileStreaming,
  HttpStatusError,
  mapLimit,
} from "../src/lib/http.js";
import {
  errorRetryAfterMs,
  fetchCandidatesToFileWithRetry,
} from "../src/downloader/requests.js";
import { makeTempDir } from "./helpers/tempDir.js";

const pendingResponses: http.ServerResponse[] = [];
const server = http.createServer((req, res) => {
  if (req.url === "/ok") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.url === "/bytes") {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(Buffer.from("payload-bytes"));
    return;
  }
  if (req.url === "/slow") {
    pendingResponses.push(res);
    return;
  }
  res.writeHead(404);
  res.end();
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert.ok(address && typeof address !== "string");
const base = `http://127.0.0.1:${address.port}`;

after(async () => {
  for (const res of pendingResponses) {
    if (!res.destroyed) res.destroy();
  }
  server.closeAllConnections();
  server.close();
  await once(server, "close").catch(() => {});
});

test("fetchJson and fetchBuffer abort on timeoutMs and caller AbortSignal", async () => {
  await assert.rejects(
    () => fetchJson(`${base}/slow`, {}, 40),
    (err: unknown) =>
      err instanceof Error &&
      (err.name === "TimeoutError" || err.name === "AbortError")
  );

  await assert.rejects(
    () => fetchBuffer(`${base}/slow`, {}, 40),
    (err: unknown) =>
      err instanceof Error &&
      (err.name === "TimeoutError" || err.name === "AbortError")
  );

  const ac = new AbortController();
  const pending = fetchJson(`${base}/slow`, { signal: ac.signal }, 5_000);
  const reason = new DOMException("caller cancelled", "AbortError");
  ac.abort(reason);
  await assert.rejects(
    () => pending,
    (err: unknown) => err === reason
  );
});

test("configureOutboundHttpDispatcher raises keep-alive on plain Agent without clobbering custom dispatchers", async () => {
  const sym2 = Symbol.for("undici.globalDispatcher.2");
  const original = Reflect.get(globalThis, sym2) as unknown;
  try {
    assert.equal(configureOutboundHttpDispatcher(30_000, 60_000), true);

    const res = await fetchJson(`${base}/ok`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.data, { ok: true });
    const bytes = await fetchBuffer(`${base}/bytes`);
    assert.equal(bytes.toString("utf8"), "payload-bytes");

    class CustomProxyDispatcher {
      dispatch = mock.fn();
    }
    const custom = new CustomProxyDispatcher();
    Reflect.set(globalThis, sym2, custom);
    assert.equal(configureOutboundHttpDispatcher(30_000, 60_000), false);
    assert.equal(Reflect.get(globalThis, sym2), custom);
    assert.equal(custom.dispatch.mock.callCount(), 0);
  } finally {
    if (original !== undefined) Reflect.set(globalThis, sym2, original);
  }
});

test("fetchCandidatesToFileWithRetry skips permanently failing mirrors on subsequent rounds while retrying transient ones", async (t) => {
  const tmpDir = makeTempDir("htosho-mirrors-", t);
  const dest = path.join(tmpDir, "001.png");
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  const pngBytes = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  let mirror2Attempts = 0;

  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("/mirror1")) {
      return new Response("missing", { status: 404 });
    }
    if (url.includes("/mirror2")) {
      mirror2Attempts++;
      if (mirror2Attempts === 1) {
        return new Response("slow down", {
          status: 429,
          headers: { "retry-after": "0" },
        });
      }
      return new Response(pngBytes, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    throw new Error(`Unexpected mirror URL: ${url}`);
  }) as typeof fetch;

  try {
    const res = await fetchCandidatesToFileWithRetry(
      ["https://cdn.test/mirror1", "https://cdn.test/mirror2"],
      {},
      dest,
      {}
    );
    assert.equal(res.index, 1);
    assert.equal(res.url, "https://cdn.test/mirror2");
    assert.equal(res.bytes, pngBytes.length);
    assert.deepEqual(calls, [
      "https://cdn.test/mirror1",
      "https://cdn.test/mirror2",
      "https://cdn.test/mirror2",
    ]);
    assert.deepEqual(fs.readFileSync(dest), Buffer.from(pngBytes));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetchToFileStreaming rejects empty, truncated, and HTML responses and carries Retry-After on 429", async (t) => {
  const dir = makeTempDir("htosho-stream-", t);
  const dest = path.join(dir, "page");
  const originalFetch = globalThis.fetch;

  try {
    // 1. 0-byte HTTP 200 body rejected; neither dest nor .part remains.
    globalThis.fetch = (async () =>
      new Response(Buffer.alloc(0), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      })) as typeof fetch;
    await assert.rejects(
      fetchToFileStreaming("https://cdn.test/empty.jpg", {}, dest, {}, 5000, {
        rejectHtml: true,
      }),
      /Empty response body/i
    );
    assert.equal(fs.existsSync(dest), false);
    assert.equal(fs.existsSync(`${dest}.part`), false);

    // 2. Truncated body (declared Content-Length > actual received bytes without Content-Encoding).
    globalThis.fetch = (async () =>
      new Response(Buffer.from("short"), {
        status: 200,
        headers: { "content-type": "image/jpeg", "content-length": "100" },
      })) as typeof fetch;
    await assert.rejects(
      fetchToFileStreaming("https://cdn.test/trunc.jpg", {}, dest, {}, 5000, {
        rejectHtml: true,
      }),
      /Incomplete download: received 5 of 100/
    );
    assert.equal(fs.existsSync(dest), false);
    assert.equal(fs.existsSync(`${dest}.part`), false);

    // 3. Content-Encoding present: decoded length may differ from compressed Content-Length.
    globalThis.fetch = (async () =>
      new Response(Buffer.from("decoded-image"), {
        status: 200,
        headers: {
          "content-type": "image/jpeg",
          "content-length": "200",
          "content-encoding": "gzip",
        },
      })) as typeof fetch;
    const written = await fetchToFileStreaming(
      "https://cdn.test/gzip.jpg",
      {},
      dest,
      {},
      5000,
      { rejectHtml: true }
    );
    assert.equal(written, 13);
    assert.equal(fs.readFileSync(dest, "utf8"), "decoded-image");
    fs.unlinkSync(dest);

    // 4. HTTP 200 text/html rejected when rejectHtml is true.
    globalThis.fetch = (async () =>
      new Response("<html><body>Cloudflare challenge</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as typeof fetch;
    await assert.rejects(
      fetchToFileStreaming("https://cdn.test/cf.jpg", {}, dest, {}, 5000, {
        rejectHtml: true,
      }),
      /unexpected HTML response/i
    );
    assert.equal(fs.existsSync(dest), false);

    // 5. HTTP 429 throws HttpStatusError carrying Retry-After.
    globalThis.fetch = (async () =>
      new Response("slow down", {
        status: 429,
        headers: { "retry-after": "240" },
      })) as typeof fetch;
    await assert.rejects(
      fetchToFileStreaming("https://cdn.test/rate.jpg", {}, dest, {}, 5000),
      (err: unknown) => {
        assert.ok(err instanceof HttpStatusError);
        assert.equal(err.status, 429);
        assert.equal(err.retryAfterMs, 240_000);
        assert.equal(errorRetryAfterMs(err), 240_000);
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("mapLimit stops claiming work and waits for in-flight workers before rejecting", async () => {
  const started: number[] = [];
  const { promise: second, resolve: releaseSecond } =
    Promise.withResolvers<void>();
  const firstStarted = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  let settled = false;
  const run = mapLimit([0, 1, 2, 3], 2, async (item) => {
    started.push(item);
    if (item === 0) {
      firstStarted.resolve();
      await secondStarted.promise;
      throw new Error("stop");
    }
    if (item === 1) {
      secondStarted.resolve();
      await second;
    }
    return item;
  }).finally(() => {
    settled = true;
  });
  await firstStarted.promise;
  await secondStarted.promise;
  await Promise.resolve();
  assert.equal(settled, false, "the pool waits for already-running work");
  releaseSecond();
  await assert.rejects(run, /stop/);
  assert.deepEqual(
    started,
    [0, 1],
    "no work is claimed after the first failure"
  );
});
