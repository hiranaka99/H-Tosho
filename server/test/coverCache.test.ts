import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

// The cover cache writes under DATA_DIR: keep test covers out of the real one.
const dataDir = mkdtempSync(path.join(tmpdir(), "htosho-cover-cache-"));
process.env.HTOSHO_DATA_DIR = dataDir;

/** Every cover in these tests is this many bytes. */
const COVER_BYTES = 4096;
// Room for three covers on disk (each stored with a small type header), not four.
process.env.HTOSHO_COVER_CACHE_MAX_BYTES = String(3.5 * COVER_BYTES);

const { mediaRouter } = await import("../src/routes/media.js");
const { coverCacheSettled } = await import("../src/downloader/coverFetch.js");

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const HOUR_MS = 60 * 60_000;

function coverUrl(name: string): string {
  return `https://t3.nhentai.net/galleries/${name}/cover.jpg`;
}

function proxyRequest(url: string): string {
  return `/media?u=${Buffer.from(url, "utf8").toString("base64url")}`;
}

/** A JPEG-signed cover of `size` bytes whose body is filled with `fill`. */
function jpeg(size: number, fill: number): Uint8Array {
  const bytes = new Uint8Array(size).fill(fill);
  bytes.set([0xff, 0xd8, 0xff, 0xe0]);
  return bytes;
}

/** Serve covers from a table, logging which ones reach the CDN. */
function stubCdn(covers: Record<string, Uint8Array>): string[] {
  const requested: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    const name = Object.keys(covers).find((key) => coverUrl(key) === url);
    if (!name) return new Response(null, { status: 404 });
    requested.push(name);
    return new Response(covers[name], {
      headers: { "Content-Type": "image/jpeg" },
    });
  };
  return requested;
}

const CACHE_DIR = path.join(dataDir, "media-cache");

/** Delete every file in the disk cache, so only the memory cache can answer. */
function wipeDiskCache(): void {
  for (const name of readdirSync(CACHE_DIR)) rmSync(path.join(CACHE_DIR, name));
}

/** Show each cover once through the proxy, letting disk work settle. */
async function showAll(
  app: ReturnType<typeof mediaRouter>,
  names: string[]
): Promise<void> {
  for (const name of names) {
    const res = await app.request(proxyRequest(coverUrl(name)));
    assert.equal(res.status, 200);
    await res.arrayBuffer();
  }
  await coverCacheSettled();
}

/** The disk-cache file name for a cover URL (older builds named it the same way). */
function entryName(url: string): string {
  return createHash("sha256").update(url, "utf8").digest("hex");
}

/** Store a cover the way older builds did: raw bytes plus a `.type` sidecar. */
function writeLegacyEntry(
  name: string,
  bytes: Uint8Array,
  type: string
): string {
  const file = path.join(CACHE_DIR, entryName(coverUrl(name)));
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(file, bytes);
  writeFileSync(file + ".type", type);
  return file;
}

describe("cover memory cache", () => {
  afterEach(async () => {
    await coverCacheSettled();
    wipeDiskCache();
  });

  it("keeps the 500 most recently shown covers in memory", async () => {
    const names = Array.from({ length: 501 }, (_, i) => `entry-${i}`);
    const covers = Object.fromEntries(
      names.map((name, i) => [name, jpeg(1024, i % 256)])
    );
    const requested = stubCdn(covers);
    const app = mediaRouter();
    await showAll(app, names);
    assert.equal(requested.length, 501);

    // With the disk cache gone, the newest 500 come from memory alone; the
    // first one shown was pushed out and goes back to the CDN.
    wipeDiskCache();
    requested.length = 0;
    await showAll(app, names.slice(1));
    assert.deepEqual(requested, []);
    await showAll(app, names.slice(0, 1));
    assert.deepEqual(requested, [names[0]]);
  });

  it("keeps the memory cache within 64 MiB however few covers it holds", async () => {
    const names = Array.from({ length: 33 }, (_, i) => `large-${i}`);
    const covers = Object.fromEntries(
      names.map((name, i) => [name, jpeg(2 * 1024 * 1024, i)])
    );
    const requested = stubCdn(covers);
    const app = mediaRouter();
    await showAll(app, names);
    assert.equal(requested.length, 33);

    // 32 covers of 2 MiB fill the 64 MiB budget: the 33rd pushed the first out.
    wipeDiskCache();
    requested.length = 0;
    await showAll(app, names.slice(1));
    assert.deepEqual(requested, []);
    await showAll(app, names.slice(0, 1));
    assert.deepEqual(requested, [names[0]]);
  });
});

describe("legacy cover sidecars", () => {
  afterEach(async () => {
    await coverCacheSettled();
    wipeDiskCache();
  });

  it("serves a legacy cover with its sidecar's type, then drops the sidecar", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const bytes = jpeg(COVER_BYTES, 9);
    const file = writeLegacyEntry("legacy-read", bytes, "image/png");
    const requested = stubCdn({});
    const app = mediaRouter();

    async function show(): Promise<void> {
      const res = await app.request(proxyRequest(coverUrl("legacy-read")));
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "image/png");
      assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
      await coverCacheSettled();
    }

    await show();
    assert.equal(existsSync(file + ".type"), false);
    // Past the memory cache's lifetime the cover still comes from disk, with
    // the type the sidecar carried.
    t.mock.timers.tick(2 * HOUR_MS);
    await show();
    assert.deepEqual(requested, []);
  });

  it("leaves sidecars alone on a cover write; eviction removes them", async () => {
    // A sidecar left behind for a cover that is no longer on disk.
    const stale = writeLegacyEntry("rewritten", jpeg(COVER_BYTES, 10), "x");
    rmSync(stale);
    const covers = {
      rewritten: jpeg(COVER_BYTES, 11),
      i: jpeg(COVER_BYTES, 12),
      j: jpeg(COVER_BYTES, 13),
      k: jpeg(COVER_BYTES, 14),
    };
    const requested = stubCdn(covers);
    const app = mediaRouter();
    async function show(name: keyof typeof covers): Promise<void> {
      const res = await app.request(proxyRequest(coverUrl(name)));
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "image/jpeg");
      assert.deepEqual(new Uint8Array(await res.arrayBuffer()), covers[name]);
      await coverCacheSettled();
    }

    await show("rewritten");
    assert.equal(existsSync(stale + ".type"), true);

    // Three more covers push the rewritten one out of the three-cover disk
    // budget, and its sidecar goes with it.
    await show("i");
    await show("j");
    await show("k");
    assert.deepEqual(requested, ["rewritten", "i", "j", "k"]);
    assert.equal(existsSync(stale), false);
    assert.equal(existsSync(stale + ".type"), false);
  });

  it("removes a sidecar whose cover is gone when the disk cache is swept", async () => {
    const orphan = writeLegacyEntry("orphan", jpeg(COVER_BYTES, 15), "x");
    rmSync(orphan);
    const covers = {
      l: jpeg(COVER_BYTES, 16),
      m: jpeg(COVER_BYTES, 17),
      n: jpeg(COVER_BYTES, 18),
      o: jpeg(COVER_BYTES, 19),
    };
    stubCdn(covers);
    const app = mediaRouter();
    // Four covers overflow the three-cover budget, which forces a sweep.
    for (const name of Object.keys(covers)) {
      const res = await app.request(proxyRequest(coverUrl(name)));
      assert.equal(res.status, 200);
      await res.arrayBuffer();
      await coverCacheSettled();
    }
    assert.equal(existsSync(orphan + ".type"), false);
  });
});

describe("cover cache byte budget", () => {
  // Each test ages its covers on its own mocked clock: start from an empty disk.
  afterEach(async () => {
    await coverCacheSettled();
    wipeDiskCache();
  });

  it("evicts the least recently accessed covers until the disk cache is under budget", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const covers = {
      a: jpeg(COVER_BYTES, 1),
      b: jpeg(COVER_BYTES, 2),
      c: jpeg(COVER_BYTES, 3),
      d: jpeg(2 * COVER_BYTES, 4),
    };
    const requested = stubCdn(covers);
    const app = mediaRouter();
    async function show(name: keyof typeof covers): Promise<void> {
      const res = await app.request(proxyRequest(coverUrl(name)));
      assert.equal(res.status, 200);
      assert.deepEqual(new Uint8Array(await res.arrayBuffer()), covers[name]);
      await coverCacheSettled();
    }

    // Three covers fit the budget.
    await show("a");
    await show("b");
    await show("c");
    assert.deepEqual(requested, ["a", "b", "c"]);

    // Past the memory cache's lifetime, covers come from disk. C is read
    // before A, so B is now the least recently accessed and C the next.
    t.mock.timers.tick(2 * HOUR_MS);
    await show("c");
    t.mock.timers.tick(60_000);
    await show("a");
    assert.deepEqual(requested, ["a", "b", "c"]);

    // A double-size cover leaves room for only one other: B and C go.
    t.mock.timers.tick(60_000);
    await show("d");
    assert.deepEqual(requested, ["a", "b", "c", "d"]);

    t.mock.timers.tick(2 * HOUR_MS);
    await show("a");
    await show("d");
    assert.deepEqual(requested, ["a", "b", "c", "d"]);
    await show("b");
    await show("c");
    assert.deepEqual(requested, ["a", "b", "c", "d", "b", "c"]);
  });

  it("counts a cover served from memory as an access, so it outlives covers not shown since", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const covers = {
      e: jpeg(COVER_BYTES, 5),
      f: jpeg(COVER_BYTES, 6),
      g: jpeg(COVER_BYTES, 7),
      h: jpeg(2 * COVER_BYTES, 8),
    };
    const requested = stubCdn(covers);
    const app = mediaRouter();
    async function show(name: keyof typeof covers): Promise<void> {
      const res = await app.request(proxyRequest(coverUrl(name)));
      assert.equal(res.status, 200);
      assert.deepEqual(new Uint8Array(await res.arrayBuffer()), covers[name]);
      await coverCacheSettled();
    }

    await show("e");
    await show("f");
    await show("g");
    // Still within the memory cache's lifetime: E is served from memory.
    t.mock.timers.tick(2 * 60_000);
    await show("e");
    assert.deepEqual(requested, ["e", "f", "g"]);

    // The double-size cover leaves room for one other: the most recently
    // shown one, E, stays on disk while F and G go.
    t.mock.timers.tick(60_000);
    await show("h");
    t.mock.timers.tick(2 * HOUR_MS);
    await show("e");
    assert.deepEqual(requested, ["e", "f", "g", "h"]);
  });
});
