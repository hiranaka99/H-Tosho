import "./helpers/dataDir.js";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

const { coverCacheSettled, fetchCover, safeMediaType } =
  await import("../src/downloader/coverFetch.js");

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

describe("fetchCover", () => {
  it("returns the bytes and a safe raster type for an allowed cover, with the host's Referer", async () => {
    const calls: Array<{ url: string; referer: string | null }> = [];
    globalThis.fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), referer: headers.get("referer") });
      return new Response(JPEG, {
        headers: { "Content-Type": "text/html" },
      });
    };

    const url = "https://t3.nhentai.net/galleries/111/cover.jpg";
    const result = await fetchCover(url);

    assert.equal(result.ok, true);
    assert.ok(result.ok);
    assert.equal(result.type, "image/jpeg");
    assert.deepEqual([...result.bytes], [...JPEG]);
    assert.deepEqual(calls, [{ url, referer: "https://nhentai.net/" }]);
  });

  it("rejects a host outside the allowlist without fetching it", async () => {
    let fetched = 0;
    globalThis.fetch = async () => {
      fetched += 1;
      return new Response(JPEG, { headers: { "Content-Type": "image/jpeg" } });
    };

    const result = await fetchCover("https://example.com/cover.jpg");

    assert.equal(result.ok, false);
    assert.ok(!result.ok);
    assert.equal(result.reason, "not-allowed");
    assert.equal(fetched, 0);
  });

  it("does not follow a redirect off the allowlist", async () => {
    const calls: string[] = [];
    globalThis.fetch = async (input) => {
      calls.push(String(input));
      return new Response(null, {
        status: 302,
        headers: { Location: "http://169.254.169.254/latest/meta-data" },
      });
    };

    const url = "https://t3.nhentai.net/galleries/222/cover.jpg";
    const result = await fetchCover(url);

    assert.ok(!result.ok);
    assert.equal(result.reason, "unavailable");
    assert.deepEqual(calls, [url]);
  });

  it("leaves an image out of the caches when asked, but serves one that is there", async () => {
    let fetched = 0;
    globalThis.fetch = async () => {
      fetched += 1;
      return new Response(JPEG, { headers: { "Content-Type": "image/jpeg" } });
    };
    const url = "https://t3.nhentai.net/galleries/555/cover.jpg";
    const load = async (keep: boolean) => {
      assert.ok((await fetchCover(url, undefined, { keep })).ok);
      await coverCacheSettled();
      return fetched;
    };

    assert.equal(await load(false), 1);
    assert.equal(await load(false), 2);
    assert.equal(await load(true), 3);
    assert.equal(await load(false), 3);
  });

  it("rejects a body over the size cap", async () => {
    globalThis.fetch = async () =>
      new Response(new Uint8Array(20 * 1024 * 1024 + 1), {
        headers: { "Content-Type": "image/jpeg" },
      });

    const result = await fetchCover(
      "https://t3.nhentai.net/galleries/333/cover.jpg"
    );

    assert.ok(!result.ok);
    assert.equal(result.reason, "too-large");
  });

  it("doesn't take a body that broke off for one over the size cap", async () => {
    globalThis.fetch = async () =>
      new Response(
        new ReadableStream({
          start: (controller) => controller.error(new Error("socket closed")),
        }),
        { headers: { "Content-Type": "image/jpeg" } }
      );

    const result = await fetchCover(
      "https://t3.nhentai.net/galleries/334/cover.jpg"
    );

    assert.ok(!result.ok);
    assert.equal(result.reason, "unavailable");
  });

  it("tells an image that is gone from a host in trouble", async () => {
    for (const [status, reason] of [
      [404, "gone"],
      [410, "gone"],
      [429, "rate-limited"],
      [503, "unavailable"],
    ] as const) {
      globalThis.fetch = async () => new Response("", { status });
      const result = await fetchCover(
        `https://t3.nhentai.net/galleries/${status}/cover.jpg`
      );
      assert.ok(!result.ok);
      assert.equal(result.reason, reason);
    }
  });

  it("rejects a response that is not an image", async () => {
    globalThis.fetch = async () =>
      new Response("<html><script>alert(1)</script></html>", {
        headers: { "Content-Type": "text/html" },
      });

    const result = await fetchCover(
      "https://t3.nhentai.net/galleries/444/cover.jpg"
    );

    assert.ok(!result.ok);
    assert.equal(result.reason, "unavailable");
  });
});

describe("safeMediaType", () => {
  it("never serves non-raster upstream types", () => {
    const png = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d,
    ]);
    const html = Buffer.from("<html><script>alert(1)</script></html>");
    const avif = Buffer.concat([
      Buffer.from([0, 0, 0, 0x1c]),
      Buffer.from("ftypavif"),
    ]);
    assert.equal(safeMediaType("text/html; charset=utf-8", html), null);
    assert.equal(safeMediaType("image/svg+xml", html), null);
    assert.equal(
      safeMediaType("text/html", png),
      "image/png",
      "a mislabeled real image is served as what it is"
    );
    assert.equal(safeMediaType(null, avif), "image/avif");
    assert.equal(
      safeMediaType("IMAGE/AVIF", Buffer.from([1, 2])),
      "image/avif",
      "declared raster types stay (served with nosniff)"
    );
  });
});
