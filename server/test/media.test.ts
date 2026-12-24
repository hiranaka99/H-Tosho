import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtempSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it, type TestContext } from "node:test";

// The disk cache layer writes under DATA_DIR, so point the DB at a throwaway
// directory before the media module loads (it imports db/index.js at module
// level) — otherwise cached test covers leak into the real data dir.
process.env.HTOSHO_DATA_DIR = mkdtempSync(path.join(tmpdir(), "htosho-media-"));

const { mediaRouter, rewriteDoujinPages, rewriteMangaDexCoverUrl } =
  await import("../src/routes/media.js");
const { coverCacheSettled, prefetchMedia } =
  await import("../src/downloader/coverFetch.js");

const originalFetch = globalThis.fetch;
(await import("../src/services/settings.js")).setDoujinFeatures(true);

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function proxyRequest(url: string): string {
  return `/media?u=${Buffer.from(url, "utf8").toString("base64url")}`;
}

describe("media proxy", () => {
  it("fetches MangaDex covers with an application User-Agent and no Referer", async () => {
    const calls: Array<{
      url: string;
      referer: string | null;
      userAgent: string | null;
    }> = [];
    globalThis.fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      const userAgent = headers.get("user-agent");
      calls.push({
        url: String(input),
        referer: headers.get("referer"),
        userAgent,
      });
      // MangaDex challenges browser identities; the server must identify itself
      // as an application rather than claiming to be a browser without its session.
      if (userAgent !== "H-Tosho/1.0") {
        return new Response("Bot challenge not passed, refresh this page.", {
          status: 403,
        });
      }
      return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
        status: 200,
        headers: { "Content-Type": "image/jpeg" },
      });
    };

    const app = mediaRouter();
    const url = "https://uploads.mangadex.org/covers/manga-1/file-one.jpg";
    const res = await app.request(proxyRequest(url));

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/jpeg");
    assert.deepEqual(calls, [{ url, referer: null, userAgent: "H-Tosho/1.0" }]);
  });

  it("still sends the hitomi.la Referer for other hosts", async () => {
    const calls: Array<{ url: string; referer: string | null }> = [];
    globalThis.fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), referer: headers.get("referer") });
      return new Response(new Uint8Array([0x00]), {
        status: 200,
        headers: { "Content-Type": "image/avif" },
      });
    };

    const app = mediaRouter();
    const url = "https://a2.gold-usergeneratedcontent.net/file.avif";
    const res = await app.request(proxyRequest(url));

    assert.equal(res.status, 200);
    assert.deepEqual(calls, [{ url, referer: "https://hitomi.la/" }]);
  });

  it("rebuilds headers for a redirect to MangaDex without forwarding the previous Referer", async () => {
    const start =
      "https://a2.gold-usergeneratedcontent.net/redirect-to-mangadex.avif";
    const cover = "https://uploads.mangadex.org/covers/redirected/main.jpg";
    const calls: Array<{
      url: string;
      referer: string | null;
      userAgent: string | null;
    }> = [];
    globalThis.fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        referer: headers.get("referer"),
        userAgent: headers.get("user-agent"),
      });
      if (String(input) === start)
        return new Response(null, {
          status: 302,
          headers: { Location: cover },
        });
      return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
        headers: { "Content-Type": "image/jpeg" },
      });
    };

    const res = await mediaRouter().request(proxyRequest(start));
    assert.equal(res.status, 200);
    assert.deepEqual(calls, [
      {
        url: start,
        referer: "https://hitomi.la/",
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 H-Tosho/1.0",
      },
      { url: cover, referer: null, userAgent: "H-Tosho/1.0" },
    ]);
  });

  it("proxies nHentai preview images with the provider Referer", async () => {
    const calls: Array<{ url: string; referer: string | null }> = [];
    globalThis.fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), referer: headers.get("referer") });
      return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
        status: 200,
        headers: { "Content-Type": "image/jpeg" },
      });
    };

    const url = "https://i2.nhentai.net/galleries/123/1.jpg";
    const res = await mediaRouter().request(proxyRequest(url));
    assert.equal(res.status, 200);
    assert.deepEqual(calls, [{ url, referer: "https://nhentai.net/" }]);
  });

  it("prefetches allowed covers so later proxy requests skip the CDN", async () => {
    const calls: string[] = [];
    globalThis.fetch = async (input) => {
      calls.push(String(input));
      return new Response(new Uint8Array([0x01, 0x02]), {
        status: 200,
        headers: { "Content-Type": "image/avif" },
      });
    };
    const url =
      "https://a2.gold-usergeneratedcontent.net/prefetched-cover.avif";
    const result = await prefetchMedia([
      url,
      url,
      "https://example.com/not-allowed.jpg",
    ]);
    assert.deepEqual(result, { loaded: 1, failed: 0 });
    assert.deepEqual(
      calls,
      [url],
      "duplicates and disallowed hosts must not be fetched"
    );

    const res = await mediaRouter().request(proxyRequest(url));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/avif");
    assert.deepEqual(
      calls,
      [url],
      "proxy must serve the prefetched cover from cache"
    );
  });

  it("reports failed prefetches", async () => {
    globalThis.fetch = async () => new Response("nope", { status: 500 });
    const result = await prefetchMedia([
      "https://i3.nhentai.net/galleries/9/cover.jpg",
    ]);
    assert.deepEqual(result, { loaded: 0, failed: 1 });
  });

  it("rejects non-CDN nHentai hosts", async () => {
    const res = await mediaRouter().request(
      proxyRequest("https://nhentai.net/api/v2/galleries/1")
    );
    assert.equal(res.status, 400);
  });

  it("refreshes stale cached Hitomi routes after an upstream 404", async () => {
    const hash = "ab".repeat(32);
    const stale = `https://a2.gold-usergeneratedcontent.net/old/1/${hash}.avif`;
    const calls: string[] = [];
    globalThis.fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url === stale) return new Response("stale", { status: 404 });
      if (url.endsWith("/gg.js")) {
        return new Response(
          'gg.m = function () { return 0; }; gg.s = function () { return "/p/"; }; gg.b = "fresh/";'
        );
      }
      if (
        url ===
        `https://a1.gold-usergeneratedcontent.net/fresh//p//${hash}.avif`
      ) {
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "Content-Type": "image/avif" },
        });
      }
      return new Response("unexpected", { status: 404 });
    };

    const res = await mediaRouter().request(proxyRequest(stale));
    assert.equal(res.status, 200);
    assert.ok(calls.some((url) => url.endsWith("/gg.js")));
    assert.ok(calls.some((url) => url.includes("/fresh/")));
  });

  it("rejects invalid media URLs", async () => {
    globalThis.fetch = async () => {
      throw new Error("fetch should not be called");
    };
    const app = mediaRouter();
    assert.equal((await app.request("/media?u=not%20a%20url")).status, 400);
    assert.equal((await app.request("/media")).status, 400);
  });

  it("surfaces upstream failures as 502", async () => {
    globalThis.fetch = async () => new Response("nope", { status: 404 });
    const app = mediaRouter();
    const res = await app.request(
      proxyRequest("https://uploads.mangadex.org/covers/manga-1/missing.jpg")
    );
    assert.equal(res.status, 502);
  });

  it("does not follow a redirect to a non-viewer E-Hentai page", async () => {
    const fetched: string[] = [];
    // e-hentai.org passes the host allowlist, so only the viewer-path check can stop this hop.
    globalThis.fetch = async (input) => {
      const url = String(input);
      fetched.push(url);
      if (url.startsWith("https://e-hentai.org/"))
        return new Response(
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          { status: 200, headers: { "content-type": "image/png" } }
        );
      return new Response(null, {
        status: 302,
        headers: { location: "https://e-hentai.org/home.php" },
      });
    };
    const res = await mediaRouter().request(
      proxyRequest(
        "https://uploads.mangadex.org/covers/manga-1/redirect-to-eh.png"
      )
    );
    assert.equal(res.status, 502);
    assert.deepEqual(fetched, [
      "https://uploads.mangadex.org/covers/manga-1/redirect-to-eh.png",
    ]);
  });

  it("stops reading an upstream body once it exceeds the size cap", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    chunk.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let pulled = 0;
    globalThis.fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            // 40 MiB in total, twice the 20 MiB cap.
            if (++pulled > 40) controller.close();
            else controller.enqueue(chunk);
          },
        }),
        { status: 200, headers: { "content-type": "image/png" } }
      );
    const res = await mediaRouter().request(
      proxyRequest("https://uploads.mangadex.org/covers/manga-1/oversized.png")
    );
    assert.equal(res.status, 502);
    assert.ok(pulled < 40, `the proxy read ${pulled} MiB before giving up`);
  });
});

describe("rewriteMangaDexCoverUrl", () => {
  it("routes MangaDex CDN covers through the proxy and leaves other URLs untouched", () => {
    const md = "https://uploads.mangadex.org/covers/manga-1/file-one.jpg";
    assert.equal(rewriteMangaDexCoverUrl(md), proxyRequest(md));
    assert.equal(
      rewriteMangaDexCoverUrl(md, "256"),
      proxyRequest(`${md}.256.jpg`)
    );
    assert.equal(
      rewriteMangaDexCoverUrl(md, "512"),
      proxyRequest(`${md}.512.jpg`)
    );
    // Already-sized thumbnail URLs are not double-suffixed.
    assert.equal(
      rewriteMangaDexCoverUrl(`${md}.256.jpg`, "512"),
      proxyRequest(`${md}.256.jpg`)
    );
    assert.equal(
      rewriteMangaDexCoverUrl("https://s4.anilist.co/file.jpg", "256"),
      "https://s4.anilist.co/file.jpg"
    );
    assert.equal(rewriteMangaDexCoverUrl(undefined), undefined);
    assert.equal(rewriteMangaDexCoverUrl(null), undefined);
  });

  it("allows MangaDex .256.jpg and .512.jpg thumbnail variants through the media proxy", async () => {
    const fetched: string[] = [];
    globalThis.fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("user-agent"), "H-Tosho/1.0");
      assert.equal(headers.get("referer"), null);
      fetched.push(String(input));
      return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
        status: 200,
        headers: { "Content-Type": "image/jpeg" },
      });
    };

    const app = mediaRouter();
    for (const suffix of ["256", "512"] as const) {
      const thumb = `https://uploads.mangadex.org/covers/manga-thumb/cover.png.${suffix}.jpg`;
      const res = await app.request(proxyRequest(thumb));
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "image/jpeg");
    }
    assert.deepEqual(fetched, [
      "https://uploads.mangadex.org/covers/manga-thumb/cover.png.256.jpg",
      "https://uploads.mangadex.org/covers/manga-thumb/cover.png.512.jpg",
    ]);
  });
});

describe("rewriteDoujinPages", () => {
  it("returns aligned proxy URLs for primary pages and optional fallbacks", () => {
    const first = "https://i1.nhentai.net/galleries/1/1.jpg";
    const second = "https://i1.nhentai.net/galleries/1/2.jpg";
    const fallback = "https://i2.nhentai.net/galleries/1/1.jpg";
    assert.deepEqual(rewriteDoujinPages([first, second], [fallback, null]), {
      previewPages: [proxyRequest(first), proxyRequest(second)],
      previewFallbacks: [proxyRequest(fallback), null],
    });
  });
});

describe("media proxy caching", () => {
  it("serves one Hitomi image across rotated CDN prefixes from a single upstream fetch", async () => {
    const hash = "cd".repeat(32);
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return new Response(new Uint8Array([7, 7, 7]), {
        status: 200,
        headers: { "Content-Type": "image/webp" },
      });
    };
    const app = mediaRouter();
    const first = await app.request(
      proxyRequest(
        `https://w1.gold-usergeneratedcontent.net/1700000000/12/${hash}.webp`
      )
    );
    const rotated = await app.request(
      proxyRequest(
        `https://w2.gold-usergeneratedcontent.net/1700000300/12/${hash}.webp`
      )
    );
    assert.equal(first.status, 200);
    assert.equal(rotated.status, 200);
    assert.deepEqual(
      new Uint8Array(await rotated.arrayBuffer()),
      new Uint8Array([7, 7, 7])
    );
    assert.equal(calls, 1);
  });

  it("answers a matching If-None-Match with 304 and no body", async () => {
    globalThis.fetch = async () =>
      new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
        status: 200,
        headers: { "Content-Type": "image/jpeg" },
      });
    const app = mediaRouter();
    const url = proxyRequest(
      "https://uploads.mangadex.org/covers/manga-etag/cover.jpg"
    );
    const first = await app.request(url);
    const etag = first.headers.get("etag");
    assert.ok(etag?.startsWith("W/"));
    const revalidated = await app.request(url, {
      headers: { "If-None-Match": etag! },
    });
    assert.equal(revalidated.status, 304);
    assert.equal(revalidated.headers.get("etag"), etag);
    assert.equal((await revalidated.arrayBuffer()).byteLength, 0);
    const changed = await app.request(url, {
      headers: { "If-None-Match": 'W/"other"' },
    });
    assert.equal(changed.status, 200);
  });

  it("reuses the media ETag on a disk hit without hashing the image again", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const upstream = t.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(new Uint8Array([0xff, 0xd8, 0xff, 1]), {
          headers: { "Content-Type": "image/jpeg" },
        })
    );
    const app = mediaRouter();
    const url = proxyRequest(
      "https://uploads.mangadex.org/covers/disk-tag/cover.jpg"
    );
    const tag = (await app.request(url)).headers.get("etag");
    assert.ok(tag);
    await coverCacheSettled();
    t.mock.timers.tick(2 * 60 * 60_000);
    const digest = t.mock.method(globalThis.crypto.subtle, "digest");
    const hash = t.mock.method(crypto, "createHash");
    syncBuiltinESMExports();
    try {
      const response = await app.request(url, {
        headers: { "If-None-Match": tag },
      });
      assert.equal(response.status, 304);
      assert.equal(response.headers.get("etag"), tag);
      assert.equal(upstream.mock.callCount(), 1);
      assert.equal(digest.mock.callCount(), 0);
      assert.equal(
        hash.mock.calls.filter(
          ({ arguments: [algorithm] }) => algorithm === "sha1"
        ).length,
        0
      );
    } finally {
      hash.mock.restore();
      syncBuiltinESMExports();
    }
  });

  it("serves covers from disk for up to 7 days, then fetches them again", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return new Response(new Uint8Array([0xff, 0xd8, 0xff, calls]), {
        status: 200,
        headers: { "Content-Type": "image/jpeg" },
      });
    };
    const app = mediaRouter();
    const url = proxyRequest(
      "https://uploads.mangadex.org/covers/manga-expiry/cover.jpg"
    );
    const day = 24 * 60 * 60_000;

    assert.equal((await app.request(url)).status, 200);
    await coverCacheSettled();
    // Past the memory cache's lifetime: still on disk.
    t.mock.timers.tick(6 * day);
    const kept = await app.request(url);
    await coverCacheSettled();
    t.mock.timers.tick(2 * day);
    const expired = await app.request(url);

    assert.deepEqual(
      new Uint8Array(await kept.arrayBuffer()),
      new Uint8Array([0xff, 0xd8, 0xff, 1])
    );
    assert.deepEqual(
      new Uint8Array(await expired.arrayBuffer()),
      new Uint8Array([0xff, 0xd8, 0xff, 2])
    );
    assert.equal(calls, 2);
  });

  it("lets browsers keep proxied covers for a day", async () => {
    globalThis.fetch = async () =>
      new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
        status: 200,
        headers: { "Content-Type": "image/jpeg" },
      });
    const app = mediaRouter();
    const url = proxyRequest(
      "https://uploads.mangadex.org/covers/manga-lifetime/cover.jpg"
    );

    const fresh = await app.request(url);
    const revalidated = await app.request(url, {
      headers: { "If-None-Match": fresh.headers.get("etag")! },
    });

    assert.equal(fresh.status, 200);
    assert.equal(fresh.headers.get("cache-control"), "private, max-age=86400");
    assert.equal(revalidated.status, 304);
    assert.equal(
      revalidated.headers.get("cache-control"),
      "private, max-age=86400"
    );
  });
});

/** A cover URL as gg.js routing with base path `base` builds it. */
const routed = (base: string, hash: string) =>
  `https://a1.gold-usergeneratedcontent.net/${base}//p//${hash}.avif`;

/**
 * A Hitomi CDN double: gg.js serves the `served` base path, image URLs on a
 * `live` base answer 200 and every other image URL 404s (after
 * `missDelayMs`).
 */
function fakeHitomi(served: string) {
  const upstream = {
    served,
    live: new Set([served]),
    calls: [] as string[],
    missDelayMs: (_url: string) => 0,
    ggLoads: () =>
      upstream.calls.filter((url) => url.endsWith("/gg.js")).length,
  };
  globalThis.fetch = async (input) => {
    const url = String(input);
    upstream.calls.push(url);
    if (url.endsWith("/gg.js"))
      return new Response(
        `gg.m = function () { return 0; }; gg.s = function () { return "/p/"; }; gg.b = "${upstream.served}/";`
      );
    const base =
      /^https:\/\/a1\.gold-usergeneratedcontent\.net\/([^/]+)\//.exec(url)?.[1];
    if (base && upstream.live.has(base))
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "Content-Type": "image/avif" },
      });
    await new Promise((resolve) =>
      setTimeout(resolve, upstream.missDelayMs(url))
    );
    return new Response("gone", { status: 404 });
  };
  return upstream;
}

describe("stale Hitomi cover routing", () => {
  // Hitomi's gg.js routing is remembered across requests, so each test starts
  // on its own clock an hour past the previous one: no test sees routing that
  // another test loaded as warm.
  const realNow = Date.now.bind(Date);
  let clockOffset = 0;
  function coldRouting(t: TestContext) {
    clockOffset += 60 * 60_000;
    t.mock.method(Date, "now", () => realNow() + clockOffset);
  }
  /** Seconds pass: the gg.js table is still cached, but no longer brand new. */
  function laterInCacheLifetime() {
    clockOffset += 10_000;
  }

  let hashSeq = 0;
  const nextHash = () => (++hashSeq).toString(16).padStart(64, "e");
  /** Load gg.js routing through the proxy, the way an expired cover does. */
  async function warmRouting(
    app: ReturnType<typeof mediaRouter>,
    upstream: ReturnType<typeof fakeHitomi>
  ) {
    await app.request(proxyRequest(routed("expired", nextHash())));
    assert.equal(upstream.ggLoads(), 1, "warming loads gg.js once");
    upstream.calls = [];
  }

  it("fetches a stale cover at its URL under warm, newer routing without a 404 first", async (t) => {
    coldRouting(t);
    const upstream = fakeHitomi("current");
    const app = mediaRouter();
    await warmRouting(app, upstream);

    const hash = nextHash();
    const res = await app.request(proxyRequest(routed("stale", hash)));

    assert.equal(res.status, 200);
    assert.deepEqual(upstream.calls, [routed("current", hash)]);
  });

  it("fetches a small thumbnail at its own address, whatever the routing", async (t) => {
    coldRouting(t);
    const upstream = fakeHitomi("current");
    const app = mediaRouter();
    await warmRouting(app, upstream);

    const thumbnail = `https://tn.gold-usergeneratedcontent.net/webpsmallsmalltn/a/bc/${nextHash()}.webp`;
    await app.request(proxyRequest(thumbnail));

    assert.deepEqual(upstream.calls, [thumbnail]);
  });

  it("reloads gg.js after a 404 only when the cached routing gives the same URL", async (t) => {
    coldRouting(t);
    const upstream = fakeHitomi("current");
    const app = mediaRouter();
    await warmRouting(app, upstream);
    // gg.js rotates while its table is still cached.
    laterInCacheLifetime();
    upstream.served = "rotated";
    upstream.live = new Set(["rotated"]);

    const hash = nextHash();
    const res = await app.request(proxyRequest(routed("current", hash)));

    assert.equal(res.status, 200);
    assert.deepEqual(upstream.calls, [
      routed("current", hash),
      "https://ltn.gold-usergeneratedcontent.net/gg.js",
      routed("rotated", hash),
    ]);
  });

  it("reloads gg.js at most once for a grid of covers that 404 after it rotates", async (t) => {
    coldRouting(t);
    const upstream = fakeHitomi("current");
    const app = mediaRouter();
    await warmRouting(app, upstream);
    // gg.js rotates while its table is still cached.
    laterInCacheLifetime();
    upstream.served = "rotated";
    upstream.live = new Set(["rotated"]);
    // The 404s land one after another, each after the previous refresh settled.
    const hashes = Array.from({ length: 5 }, nextHash);
    upstream.missDelayMs = (url) =>
      hashes.findIndex((hash) => url.includes(hash)) * 15;

    const responses = await Promise.all(
      hashes.map(async (hash) =>
        app.request(proxyRequest(routed("current", hash)))
      )
    );

    assert.deepEqual(
      responses.map((res) => res.status),
      [200, 200, 200, 200, 200]
    );
    assert.equal(upstream.ggLoads(), 1);
  });

  it("reloads gg.js at most once for a grid of covers the CDN no longer has", async (t) => {
    coldRouting(t);
    const upstream = fakeHitomi("current");
    const app = mediaRouter();
    await warmRouting(app, upstream);
    laterInCacheLifetime();
    upstream.live = new Set();
    const hashes = Array.from({ length: 5 }, nextHash);
    upstream.missDelayMs = (url) =>
      hashes.findIndex((hash) => url.includes(hash)) * 15;

    const responses = await Promise.all(
      hashes.map(async (hash) =>
        app.request(proxyRequest(routed("current", hash)))
      )
    );

    assert.deepEqual(
      responses.map((res) => res.status),
      [502, 502, 502, 502, 502]
    );
    assert.equal(upstream.ggLoads(), 1);
  });

  it("leaves covers from other Doujin Providers alone under warm Hitomi routing", async (t) => {
    coldRouting(t);
    const upstream = fakeHitomi("current");
    const app = mediaRouter();
    await warmRouting(app, upstream);
    const cover = "https://t3.nhentai.net/galleries/181/cover.jpg";
    globalThis.fetch = async (input) => {
      upstream.calls.push(String(input));
      return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
        status: 200,
        headers: { "Content-Type": "image/jpeg" },
      });
    };

    const res = await app.request(proxyRequest(cover));

    assert.equal(res.status, 200);
    assert.deepEqual(upstream.calls, [cover]);
  });
});
