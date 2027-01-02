import { dataDir } from "./helpers/dataDir.js";
import assert from "node:assert/strict";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import zlib from "node:zlib";
import {
  ehentaiApiPost,
  ehentaiFetchText,
  fetchEhentaiImage,
  EhentaiUpstreamError,
} from "../src/downloader/ehentaiClient.js";
import {
  resetEhentaiGate,
  RequestAbortedError,
} from "../src/downloader/ehentaiGate.js";

// The pinned transport over real sockets: every request goes to a local
// server that answers for all hosts.

const unpaced = { minGapMs: 0, maxConcurrent: 4 };
resetEhentaiGate({ html: unpaced, api: unpaced, image: unpaced });

const requests: string[] = [];
let answer: http.RequestListener = (_req, res) => res.end();
const server = http.createServer((req, res) => {
  requests.push(`${req.method} ${req.headers.host}${req.url}`);
  answer(req, res);
});
await new Promise<void>((resolve) => {
  server.listen(0, "127.0.0.1", resolve);
});
after(() => {
  server.closeAllConnections();
  server.close();
  resetEhentaiGate();
});

function connectLocally(t: TestContext, handler: http.RequestListener): void {
  requests.length = 0;
  answer = handler;
  t.mock.method(dns, "lookup", ((
    _host: string,
    _options: unknown,
    callback: (error: null, found: dns.LookupAddress[]) => void
  ) => callback(null, [{ address: "93.184.216.34", family: 4 }])) as never);
  t.mock.method(https, "request", ((
    options: http.RequestOptions,
    onResponse: (res: http.IncomingMessage) => void
  ) =>
    http.request(
      {
        ...options,
        host: "127.0.0.1",
        port: (server.address() as AddressInfo).port,
        agent: undefined,
      },
      onResponse
    )) as never);
}

const page = (signal?: AbortSignal) =>
  ehentaiFetchText("https://e-hentai.org/page", {
    site: "e-hentai",
    session: { ipb_member_id: "1", ipb_pass_hash: "a".repeat(32) },
    signal,
  });
const gdata = () =>
  ehentaiApiPost({ method: "gdata", gidlist: [], namespace: 1 });
const failsAs =
  (kind: string, status: number | null = null) =>
  (error: Error) => {
    assert.ok(error instanceof EhentaiUpstreamError, error.message);
    assert.equal(error.kind, kind, error.message);
    assert.equal(error.status, status);
    return true;
  };

test("a page redirect is followed on its own host only, and a POST redirect never", async (t) => {
  let location = "/moved";
  connectLocally(t, (req, res) => {
    if (req.url === "/moved") res.end("here");
    else res.writeHead(302, { location }).end();
  });
  const moved = await page();
  assert.equal(moved.finalUrl, "https://e-hentai.org/moved");
  assert.equal(moved.body, "here");

  for (location of [
    "https://exhentai.org/moved",
    "http://e-hentai.org/moved",
    "https://e-hentai.org:8443/moved",
    "https://user@e-hentai.org/moved",
    "https://",
    "/again",
  ])
    await assert.rejects(page(), failsAs("blocked"), location);

  requests.length = 0;
  location = "/moved";
  await assert.rejects(gdata(), failsAs("unavailable", 302));
  assert.deepEqual(requests, ["POST api.e-hentai.org/api.php"]);
});

test("a refused metadata request says nothing about the session", async (t) => {
  let status = 0;
  connectLocally(t, (_req, res) => res.writeHead(status).end());
  for (status of [401, 403, 509])
    await assert.rejects(gdata(), failsAs("unavailable", status));
});

test("a compressed page is decoded, up to the size limit and only when complete", async (t) => {
  let body = zlib.gzipSync("hello");
  connectLocally(t, (_req, res) =>
    res.writeHead(200, { "content-encoding": "gzip" }).end(body)
  );
  assert.equal((await page()).body, "hello");
  body = body.subarray(0, -6);
  await assert.rejects(page(), /connection error/);
  body = zlib.gzipSync(Buffer.alloc(3 * 1024 * 1024));
  await assert.rejects(page(), /size limit/);
});

test("a request with no answer times out", async (t) => {
  const asked = Promise.withResolvers<void>();
  connectLocally(t, () => asked.resolve());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = assert.rejects(gdata(), failsAs("timeout"));
  await asked.promise;
  t.mock.timers.tick(30_000);
  await result;
});

test("cancelling ends a request before its answer and in the middle of a body", async (t) => {
  for (const start of [
    () => undefined,
    (res: http.ServerResponse) => res.write("half"),
  ]) {
    const cancel = new AbortController();
    connectLocally(t, (_req, res) => {
      start(res);
      setTimeout(() => cancel.abort(), 20);
    });
    await assert.rejects(page(cancel.signal), RequestAbortedError);
    t.mock.restoreAll();
  }
});

test("an image cut short leaves no file behind", async (t) => {
  connectLocally(t, (_req, res) => {
    res.writeHead(200, { "content-length": "5000" });
    res.write(Buffer.alloc(2000), () => res.destroy());
  });
  const destPath = path.join(dataDir, "cut-short.jpg");
  await assert.rejects(
    fetchEhentaiImage("https://node.hath.network:4443/a.jpg", {
      referer: "https://e-hentai.org/",
      destPath,
    })
  );
  assert.deepEqual(
    [destPath, `${destPath}.part`].map((file) => fs.existsSync(file)),
    [false, false]
  );
  assert.deepEqual(requests, ["GET node.hath.network:4443/a.jpg"]);
});

test("E-Hentai retains a four-minute cooldown on rate-limited requests", async (t) => {
  connectLocally(t, (_req, res) =>
    res.writeHead(429, { "retry-after": "240" }).end()
  );
  await assert.rejects(page(), { status: 429, retryAfterMs: 240_000 });
});
