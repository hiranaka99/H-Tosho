import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

// The cover cache writes under DATA_DIR: keep test covers out of the real one.
const dataDir = mkdtempSync(path.join(tmpdir(), "htosho-cover-startup-"));
process.env.HTOSHO_DATA_DIR = dataDir;

/** Every cover in these tests is this many bytes. */
const COVER_BYTES = 4096;
// Room for three covers on disk (each stored with a small type header), not four.
process.env.HTOSHO_COVER_CACHE_MAX_BYTES = String(3.5 * COVER_BYTES);

const { mediaRouter } = await import("../src/routes/media.js");
const { coverCacheSettled, scheduleCoverCacheSweep } =
  await import("../src/downloader/coverFetch.js");

const originalFetch = globalThis.fetch;
(await import("../src/services/settings.js")).setDoujinFeatures(true);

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

function jpeg(fill: number): Uint8Array {
  const bytes = new Uint8Array(COVER_BYTES).fill(fill);
  bytes.set([0xff, 0xd8, 0xff, 0xe0]);
  return bytes;
}

/** Covers stored in the disk cache (finished writes only). */
function coversOnDisk(): number {
  return readdirSync(path.join(dataDir, "media-cache")).filter(
    (name) => !name.endsWith(".tmp")
  ).length;
}

describe("startup cover cache sweep", () => {
  it("waits 30–60 seconds after boot before sweeping the disk cache, then sweeps it", async (t) => {
    // Include a cover from an earlier process that has never been requested here.
    const dir = path.join(dataDir, "media-cache");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "a".repeat(64)), jpeg(0));
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const cancel = scheduleCoverCacheSweep();
    t.after(cancel);

    const covers: Record<string, Uint8Array> = {
      a: jpeg(1),
      b: jpeg(2),
      c: jpeg(3),
      d: jpeg(4),
      e: jpeg(5),
      f: jpeg(6),
    };
    const requested: string[] = [];
    globalThis.fetch = async (input) => {
      const name = Object.keys(covers).find(
        (key) => coverUrl(key) === String(input)
      );
      if (!name) return new Response(null, { status: 404 });
      requested.push(name);
      return new Response(covers[name], {
        headers: { "Content-Type": "image/jpeg" },
      });
    };
    const app = mediaRouter();
    async function show(name: string): Promise<void> {
      const res = await app.request(proxyRequest(coverUrl(name)));
      assert.equal(res.status, 200);
      assert.deepEqual(new Uint8Array(await res.arrayBuffer()), covers[name]);
      await coverCacheSettled();
    }

    // The first grid's covers are written without a sweep competing with
    // them, even past the disk budget.
    for (const name of ["a", "b", "c", "d"]) {
      t.mock.timers.tick(1_000);
      await show(name);
    }
    t.mock.timers.tick(30_000 - 4_000 - 1);
    await coverCacheSettled();
    assert.equal(coversOnDisk(), 5);

    // At 80% of the 3.5-cover budget, two full covers fit.
    t.mock.timers.tick(30_001);
    await coverCacheSettled();
    assert.equal(coversOnDisk(), 2);
    const scans = t.mock.method(fs, "readdir");
    const stats = t.mock.method(fs, "stat");
    await show("e");
    assert.equal(coversOnDisk(), 3);
    await show("f");
    assert.equal(coversOnDisk(), 2);
    assert.equal(scans.mock.callCount(), 0);
    assert.ok(stats.mock.callCount() <= 2, "at most one lookup per new cover");
    t.mock.timers.tick(2 * HOUR_MS);
    await show("e");
    assert.deepEqual(requested, ["a", "b", "c", "d", "e", "f"]);
    await show("a");
    assert.deepEqual(requested, ["a", "b", "c", "d", "e", "f", "a"]);
  });
});
