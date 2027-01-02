import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { EhentaiUpstreamError } from "../src/downloader/ehentaiClient.js";
import { createPageTransfer } from "../src/downloader/pageTransfer.js";
import { downloadPages } from "../src/downloader/transfer.js";
import { padPage } from "../src/downloader/util.js";
import type { DoujinGallery } from "../src/downloader/types.js";
import type { RunContext } from "../src/downloader/runtime.js";
import { onePageGallery } from "./helpers/downloads.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const gallery: DoujinGallery = {
  source: "hitomi",
  galleryId: "test",
  title: "Test",
  tags: [],
  artists: [],
  pages: ["https://cdn.test/0.jpg"],
};

function scratch(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-page-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function useClock(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  t.mock.method(Math, "random", () => 0.5);
}

async function advanceBackoff(t: TestContext, delay: number) {
  await flush();
  t.mock.timers.tick(delay - 1);
  await flush();
  t.mock.timers.tick(1);
}

test("E-Hentai forces a new route on each retry and stops after four attempts", async (t) => {
  useClock(t);
  const attempts: [number, boolean | undefined][] = [];
  const transfer = createPageTransfer(
    {
      ...gallery,
      source: "ehentai",
      async downloadPage(_index, _path, opts) {
        attempts.push([Date.now(), opts.forceRefresh]);
        throw new EhentaiUpstreamError(
          "Server unavailable",
          "unavailable",
          503
        );
      },
    },
    new AbortController().signal
  );
  const failure = assert.rejects(
    transfer(0, path.join(scratch(t), "0")),
    /Server unavailable/
  );
  for (const delay of [2000, 6000, 15000]) {
    await advanceBackoff(t, delay);
  }
  await failure;
  assert.deepEqual(attempts, [
    [0, false],
    [2000, true],
    [8000, true],
    [23000, true],
  ]);
});

test("mirrors get five rounds per route and only one forced refresh", async (t) => {
  useClock(t);
  const attempts: number[] = [];
  const routes: boolean[] = [];
  t.mock.method(globalThis, "fetch", async () => {
    attempts.push(Date.now());
    return new Response(null, { status: 503 });
  });
  const transfer = createPageTransfer(
    {
      ...gallery,
      async resolvePageUrl(index, options) {
        routes.push(!!options?.forceRefresh);
        return [gallery.pages[index]];
      },
    },
    new AbortController().signal
  );
  const failure = assert.rejects(
    transfer(0, path.join(scratch(t), "0")),
    /HTTP 503/
  );
  const rounds = [2000, 6000, 15000, 40000];
  for (const delay of [...rounds, 15000, ...rounds]) {
    await advanceBackoff(t, delay);
  }
  await failure;
  assert.deepEqual(routes, [false, true]);
  assert.deepEqual(
    attempts,
    [0, 2000, 8000, 23000, 63000, 78000, 80000, 86000, 101000, 141000]
  );
});

test("workers share the latest successful mirror only within their run and refreshed routes start at the primary", async (t) => {
  const dir = scratch(t);
  const resolving = Promise.withResolvers<void>();
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const { pathname } = new URL(url);
    calls.push(pathname);
    if (pathname === "/0.jpg" || pathname.startsWith("/2.")) {
      return new Response(null, { status: 404 });
    }
    return new Response("image");
  });
  const fixture: DoujinGallery = {
    ...gallery,
    pages: [0, 1, 2, 3].map((i) => `https://cdn.test/${i}.jpg`),
    async resolvePageUrl(index, options) {
      if (index === 1) await resolving.promise;
      const base = `https://cdn.test/${options?.forceRefresh ? "fresh" : index}`;
      return [base + ".jpg", base + ".jpg", "", base + ".webp", base + ".webp"];
    },
  };
  const transfer = createPageTransfer(fixture, new AbortController().signal);
  const pending = transfer(1, path.join(dir, "1"));
  await transfer(0, path.join(dir, "0"));
  resolving.resolve();
  assert.deepEqual(await pending, { bytes: 5, ext: "webp" });

  const otherRun = createPageTransfer(fixture, new AbortController().signal);
  await otherRun(3, path.join(dir, "other"));
  await transfer(2, path.join(dir, "2"));
  await transfer(3, path.join(dir, "3"));
  assert.deepEqual(calls, [
    "/0.jpg",
    "/0.webp",
    "/1.webp",
    "/3.jpg",
    "/2.webp",
    "/2.jpg",
    "/fresh.jpg",
    "/3.jpg",
  ]);
});

test("E-Hentai discards partial progress, switches stale nodes immediately and honors Retry-After", async (t) => {
  useClock(t);
  const events: (string | number)[] = [];
  let attempts = 0;
  const transfer = createPageTransfer(
    {
      ...gallery,
      source: "ehentai",
      async downloadPage(_index, _path, opts) {
        attempts++;
        opts.onAttemptStart?.();
        opts.onProgress?.(attempts, null);
        if (attempts === 1)
          throw new EhentaiUpstreamError("Stale node", "unavailable", 404);
        if (attempts === 2)
          throw new EhentaiUpstreamError(
            "Slow down",
            "rate-limited",
            429,
            3000
          );
        return { bytes: 3, ext: "png" };
      },
    },
    new AbortController().signal
  );
  const result = transfer(0, path.join(scratch(t), "0"), {
    onAttemptStart: () => events.push(`start at ${Date.now()}`),
    onProgress: (bytes) => events.push(bytes),
    onDiscard: () => events.push("discard"),
  });
  await advanceBackoff(t, 3000);
  assert.deepEqual(await result, { bytes: 3, ext: "png" });
  assert.deepEqual(events, [
    "start at 0",
    1,
    "discard",
    "start at 0",
    2,
    "discard",
    "start at 3000",
    3,
  ]);
});

for (const source of ["hitomi", "ehentai"] as const) {
  test(`cancelling ${source} during backoff stops the page without another request`, async (t) => {
    useClock(t);
    const dir = scratch(t);
    const controller = new AbortController();
    let calls = 0;
    const fixture: DoujinGallery = { ...gallery, source };
    if (source === "ehentai") {
      fixture.downloadPage = async () => {
        calls++;
        throw new EhentaiUpstreamError(
          "Server unavailable",
          "unavailable",
          503
        );
      };
    } else {
      t.mock.method(globalThis, "fetch", async () => {
        calls++;
        return new Response(null, { status: 503 });
      });
    }
    const transfer = createPageTransfer(fixture, controller.signal);
    const cancelled = assert.rejects(
      transfer(0, path.join(dir, "0")),
      /Cancelled by user/
    );
    await flush();
    assert.equal(calls, 1);
    controller.abort(new Error("Cancelled by user"));
    await cancelled;
    t.mock.timers.tick(60_000);
    await flush();
    assert.equal(calls, 1);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
}

test("a mirror round waits for both cooldowns and passes the longer one to the queue", async (t) => {
  useClock(t);
  const attempts: number[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    attempts.push(Date.now());
    return new Response(null, {
      status: 429,
      headers: { "retry-after": url === gallery.pages[0] ? "240" : "60" },
    });
  });
  const transfer = createPageTransfer(
    { ...gallery, pageFallbacks: ["https://other.test/0.jpg"] },
    new AbortController().signal
  );
  const failure = assert.rejects(transfer(0, path.join(scratch(t), "0")), {
    retryAfterMs: 240_000,
  });
  for (let i = 0; i < 4; i++) await advanceBackoff(t, 240_000);
  await failure;
  assert.deepEqual(
    attempts,
    [
      0, 0, 240_000, 240_000, 480_000, 480_000, 720_000, 720_000, 960_000,
      960_000,
    ]
  );
});

function transferSettings(
  overrides: Partial<{
    maxConcurrentDownloads: number;
    maxImageConcurrency: number;
    requestDelayMs: number;
  }> = {}
) {
  return {
    downloadDirectory: "",
    format: "cbz" as const,
    maxConcurrentDownloads: 1,
    maxImageConcurrency: 1,
    requestDelayMs: 0,
    nhentaiApiKey: "",
    nhentaiBannedTags: [],
    hitomiBannedTags: [],
    ehentaiBannedTags: [],
    ...overrides,
  };
}

function runCtx(): RunContext {
  return {
    cancelled: false,
    paused: false,
    shuttingDown: false,
    committing: false,
    controller: new AbortController(),
  };
}

test("a retry drops the failed attempt's bytes while another worker reports progress", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const refreshing = Promise.withResolvers<void>();
  const reported = Promise.withResolvers<void>();
  const bytes: number[] = [];
  const retryGallery: DoujinGallery = onePageGallery("progress", {
    source: "ehentai",
    title: "Retry progress",
    pages: ["https://cdn.test/a.jpg", "https://cdn.test/b.jpg"],
    async downloadPage(index, dest, opts) {
      if (index === 0 && !opts.forceRefresh) {
        opts.onAttemptStart?.();
        opts.onProgress?.(10, null);
        throw new EhentaiUpstreamError("Stale node", "unavailable", 404);
      }
      if (index === 0) {
        refreshing.resolve();
        await reported.promise;
      } else {
        await refreshing.promise;
        t.mock.timers.tick(100);
      }
      opts.onAttemptStart?.();
      opts.onProgress?.(3, 3);
      if (index === 1) reported.resolve();
      fs.writeFileSync(dest, "img");
      return { bytes: 3, ext: "jpg" };
    },
  });
  await downloadPages(
    retryGallery,
    1,
    transferSettings({ maxImageConcurrency: 2 }),
    runCtx(),
    scratch(t),
    (_id, patch) => {
      if (typeof patch.bytesCurrent === "number")
        bytes.push(patch.bytesCurrent);
    }
  );
  assert.deepEqual(bytes.slice(0, 2), [10, 3]);
  assert.equal(bytes.at(-1), 6);
});

test("the last failed mirror decides whether a page gets a route refresh", async (t) => {
  for (const [first, last] of [
    [404, 403],
    [403, 404],
  ]) {
    const calls: string[] = [];
    const startedAt = Date.now();
    globalThis.fetch = async (input) => {
      const { pathname } = new URL(String(input));
      calls.push(pathname);
      if (pathname === "/fresh.webp") return new Response("image");
      return new Response(null, { status: pathname === "/a" ? first : last });
    };
    const mixedGallery: DoujinGallery = onePageGallery("mixed", {
      source: "nhentai",
      title: "Mixed mirror errors",
      pages: ["https://cdn.test/static.jpg"],
      async resolvePageUrl(_index, opts) {
        return opts?.forceRefresh
          ? ["https://cdn.test/fresh.webp"]
          : ["https://cdn.test/a", "https://cdn.test/b", "https://cdn.test/c"];
      },
    });
    const result = downloadPages(
      mixedGallery,
      1,
      transferSettings(),
      runCtx(),
      scratch(t),
      () => {}
    );
    if (last === 403) {
      await assert.rejects(result, /HTTP 403/);
      assert.deepEqual(calls, ["/a", "/b", "/c"]);
    } else {
      assert.equal((await result)[0].name, "01.webp");
      assert.deepEqual(calls, ["/a", "/b", "/c", "/fresh.webp"]);
      assert.ok(Date.now() - startedAt < 2000, "a 404 waits for no retry");
    }
  }
});

test("resumed progress is reported before the next page finishes", async (t) => {
  const resumeDir = scratch(t);
  fs.writeFileSync(path.join(resumeDir, "0"), Buffer.alloc(120, 1));
  fs.writeFileSync(path.join(resumeDir, "1"), Buffer.alloc(130, 2));
  const releasePage2 = Promise.withResolvers<void>();
  const startedPage2 = Promise.withResolvers<void>();
  const progressEvents: Array<{
    current: number;
    total: number;
    bytes: number;
  }> = [];
  globalThis.fetch = (async () => {
    startedPage2.resolve();
    await releasePage2.promise;
    return new Response(Buffer.alloc(100, 3), {
      status: 200,
      headers: { "content-type": "image/jpeg" },
    });
  }) as typeof fetch;
  const resumeGallery: DoujinGallery = onePageGallery("res-imm", {
    title: "Resume Imm",
    pages: [
      "https://cdn.test/0.jpg",
      "https://cdn.test/1.jpg",
      "https://cdn.test/2.jpg",
    ],
  });
  const promise = downloadPages(
    resumeGallery,
    4,
    transferSettings(),
    runCtx(),
    resumeDir,
    (_id, patch) => {
      progressEvents.push({
        current: patch.progressCurrent ?? -1,
        total: patch.progressTotal ?? -1,
        bytes: patch.bytesCurrent ?? -1,
      });
    }
  );
  await startedPage2.promise;
  assert.ok(
    progressEvents.length >= 1,
    "resumed progress must be emitted before page 2 finishes"
  );
  assert.equal(progressEvents[0].current, 2);
  assert.equal(progressEvents[0].total, 3);
  assert.equal(progressEvents[0].bytes, 250);
  releasePage2.resolve();
  await promise;
});

test("page names sort numerically even at five digits", () => {
  assert.equal(padPage(1, 5), "01");
  assert.ok(padPage(9999, 10000) < padPage(10000, 10000));
});
