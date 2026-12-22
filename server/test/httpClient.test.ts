import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { after, mock, test } from "node:test";
import {
  configureOutboundHttpDispatcher,
  fetchBuffer,
  fetchJson,
} from "../src/lib/http.js";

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
  ac.abort(new DOMException("caller cancelled", "AbortError"));
  await assert.rejects(
    () => pending,
    (err: unknown) => err instanceof Error && err.name === "AbortError"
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
