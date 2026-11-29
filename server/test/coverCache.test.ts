import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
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

describe("cover cache byte budget", () => {
  // Each test ages its covers on its own mocked clock: start from an empty disk.
  afterEach(async () => {
    await coverCacheSettled();
    const dir = path.join(dataDir, "media-cache");
    for (const name of readdirSync(dir)) rmSync(path.join(dir, name));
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
