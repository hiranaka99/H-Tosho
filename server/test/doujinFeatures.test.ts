import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { scanJob } from "./helpers/scanKavita.js";
import { until } from "./helpers/waiting.js";
import { asWebApp } from "./helpers/webApp.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-doujin-"));
process.env.HTOSHO_DATA_DIR = dataDir;
delete process.env.DO_NOT_TRACK;
// The DB module reads HTOSHO_DATA_DIR at module initialization, so these test imports must follow the environment setup.
const { closeDb, initDb } = await import("../src/db/index.js");
const { createApp } = await import("../src/app.js");
const { doujinFeaturesOn, getDownloaderSettings, setDoujinFeatures } =
  await import("../src/services/settings.js");
const { runJob } = await import("../src/jobs/executor.js");
const { DownloadQueue } = await import("../src/downloader/engine.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { startRecommendationPreloading } =
  await import("../src/services/recommendations.js");

const original = { ...doujinProviders };
initDb();
after(() => {
  Object.assign(doujinProviders, original);
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
beforeEach(() => Object.assign(doujinProviders, original));

const app = asWebApp(createApp({ webDist: null }));
let session = "";
async function call(method: string, url: string, body?: unknown) {
  const response = await app.request(`/api${url}`, {
    method,
    headers: { "content-type": "application/json", cookie: session },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  session = response.headers.get("set-cookie")?.split(";", 1)[0] ?? session;
  const reply: unknown = await response.json();
  return { status: response.status, reply };
}
const account = { username: "owner", password: "correct horse" };
const signedIn = (doujinFeatures: string) => ({
  authenticated: true,
  username: "owner",
  doujinFeatures,
});

test("a new account starts without an answer, and only a signed-in browser is told it", async () => {
  assert.deepEqual((await call("GET", "/auth/status")).reply, {
    setupRequired: true,
    showUsageNotice: true,
    authenticated: false,
    username: null,
    doujinFeatures: null,
  });
  assert.deepEqual(
    (await call("POST", "/auth/setup", account)).reply,
    signedIn("unanswered")
  );

  assert.equal(
    (await call("PUT", "/settings/doujin-features", { enabled: "yes" })).status,
    400
  );
  for (const [enabled, state] of [
    [false, "off"],
    [true, "on"],
  ] as const) {
    assert.deepEqual(
      (await call("PUT", "/settings/doujin-features", { enabled })).reply,
      { ok: true, doujinFeatures: state }
    );
    assert.deepEqual((await call("GET", "/auth/status")).reply, {
      setupRequired: false,
      ...signedIn(state),
    });
    assert.deepEqual(
      (await call("POST", "/auth/login", account)).reply,
      signedIn(state)
    );
  }
});

test("Tasks that search Doujin Providers are refused while the features are off", async () => {
  setDoujinFeatures(false);
  for (const type of [
    "check-watched-searches",
    "find-better-editions",
  ] as const)
    await assert.rejects(
      runJob(scanJob(type), () => {}),
      {
        message:
          "The doujinshi features are off. Turn them on in Settings → Sources.",
      }
    );
});

test("turning the features off lets a running download finish and holds the queued one", async () => {
  setDoujinFeatures(true);
  const requested: string[] = [];
  const page = Promise.withResolvers<void>();
  doujinProviders.hitomi = {
    ...original.hitomi,
    async getGallery(galleryId) {
      requested.push(galleryId);
      return {
        source: "hitomi",
        galleryId,
        title: `Gallery ${galleryId}`,
        tags: [],
        artists: [],
        pages: ["https://example.test/1.jpg"],
        async downloadPage(_index, destPath) {
          await page.promise;
          await fs.promises.writeFile(destPath, "page");
          return { bytes: 4, ext: "jpg" };
        },
      };
    },
  };
  const queue = new DownloadQueue(
    () => ({
      ...getDownloaderSettings(),
      downloadDirectory: path.join(dataDir, "out"),
      maxConcurrentDownloads: 1,
    }),
    () => !doujinFeaturesOn()
  );
  const running = queue.enqueue("hitomi", "running", null);
  const waiting = queue.enqueue("hitomi", "waiting", null);
  await until(() => requested.length === 1, "the first download to start");

  setDoujinFeatures(false);
  page.resolve();
  await until(
    () =>
      queue.get(running)?.status === "completed" && !queue.isRunning(running),
    "the running download to finish"
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(queue.get(waiting)?.status, "queued");
  assert.deepEqual(requested, ["running"]);

  setDoujinFeatures(true);
  queue.onSettingsChanged();
  await until(
    () => queue.get(waiting)?.status === "completed",
    "the queued download to finish"
  );
  await queue.shutdown();
});

test("a preparation cut short warms no covers and is not kept as the day's picks", async () => {
  const cutShort = Promise.withResolvers<void>();
  let searches = 0;
  doujinProviders.hitomi = {
    ...original.hitomi,
    async search() {
      const n = searches++;
      if (!stopped) {
        await cutShort.promise;
        return [];
      }
      return Array.from({ length: 30 }, (_, index) => ({
        source: "hitomi" as const,
        galleryId: `${n}${index}`,
        title: `Gallery ${n} ${index}`,
        artists: [`Artist ${n} ${index}`],
        tags: [],
        coverUrl: `https://example.test/${n}-${index}.jpg`,
      }));
    },
  };
  const warmed: { by: string; covers: number }[] = [];
  const warmer = (by: string) => async (urls: string[]) => {
    warmed.push({ by, covers: urls.length });
    return { loaded: urls.length, failed: 0 };
  };
  let stopped = false;
  const stop = startRecommendationPreloading(warmer("first"));
  await until(() => searches > 0, "the preloading to search");
  stop();
  stopped = true;
  cutShort.resolve();

  const stopAgain = startRecommendationPreloading(warmer("second"));
  await until(() => warmed.length > 0, "the next start to warm covers");
  stopAgain();
  assert.deepEqual(
    warmed.map(({ by }) => by),
    ["second"]
  );
  assert.ok(warmed[0].covers > 0, "the day's picks must be complete");
});
