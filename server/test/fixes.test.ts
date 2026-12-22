import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { readJson } from "./helpers/json.js";

// Isolated DB before the db module loads.
process.env.HTOSHO_DATA_DIR = mkdtempSync(path.join(tmpdir(), "htosho-fixes-"));

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const { initDb, getDb, schema } = await import("../src/db/index.js");
initDb();
(await import("../src/services/settings.js")).setDoujinFeatures(true);

const { fetchJson } = await import("../src/lib/http.js");
const { isJobType, jobQueue, JobCancelled } =
  await import("../src/jobs/queue.js");
const { testNotification } = await import("../src/notify/dispatcher.js");
const {
  MAX_POLL_INTERVAL_HOURS,
  MAX_WATCHED_SEARCH_INTERVAL_MINUTES,
  getDownloaderSettings,
  getNotificationSettings,
  getPollIntervalHours,
  getWatchedSearchIntervalMinutes,
  onSettingChange,
  parseDownloaderSettings,
  parseNotificationSettings,
  setNotificationSettings,
  setPollIntervalHours,
  setWatchedSearchIntervalMinutes,
} = await import("../src/services/settings.js");
const { anilistProvider } = await import("../src/providers/anilist.js");
const { mediaRouter } = await import("../src/routes/media.js");
const { mediaProxyUrl } = await import("../src/downloader/publicCovers.js");
const { mapLimit } = await import("../src/lib/http.js");
const { addWatchedSearch, checkWatchedSearches } =
  await import("../src/services/watchedSearches.js");
const { autoMatch } = await import("../src/match/autoMatcher.js");
const { AUTO_MATCH_THRESHOLD, titleScore, titleSearchParts } =
  await import("../src/match/normalize.js");
const { api, kavitaCoverUrl } = await import("../src/routes/api.js");
const { anilistPacing } = await import("../src/providers/anilistClient.js");
// Pace the shared AniList client in milliseconds instead of seconds.
Object.assign(anilistPacing, { minIntervalMs: 0, retryBaseMs: 1 });

describe("fetchJson error contract", () => {
  it("throws on non-2xx by default", async () => {
    globalThis.fetch = (async () =>
      Response.json({ error: "boom" }, { status: 500 })) as typeof fetch;
    await assert.rejects(() => fetchJson("https://example.com/x"), /HTTP 500/);
  });

  it("returns the response when raw is set", async () => {
    globalThis.fetch = (async () =>
      Response.json({ error: "boom" }, { status: 429 })) as typeof fetch;
    const res = await fetchJson("https://example.com/x", {}, 5_000, {
      raw: true,
    });
    assert.equal(res.status, 429);
    assert.deepEqual(res.data, { error: "boom" });
  });

  it("strips query strings from the thrown URL (no credential leak)", async () => {
    globalThis.fetch = (async () =>
      new Response("nope", { status: 400 })) as typeof fetch;
    await assert.rejects(
      () =>
        fetchJson(
          "https://example.com/api/Image/series-cover?seriesId=1&apiKey=SECRET"
        ),
      (e: Error) =>
        e.message.includes("HTTP 400") && !e.message.includes("SECRET")
    );
  });
});

describe("Kavita cover cache keys", () => {
  it("changes after a successful sync and stays stable between syncs", () => {
    const before = kavitaCoverUrl(42, "series42.png", null);
    const after = kavitaCoverUrl(
      42,
      "series42.png",
      "2026-09-20T15:40:00.000Z"
    );

    assert.equal(before, "/api/kavita/series/42/cover?v=series42.png");
    assert.equal(
      after,
      "/api/kavita/series/42/cover?v=2026-09-20T15%3A40%3A00.000Z"
    );
    assert.notEqual(after, before);
    assert.equal(
      kavitaCoverUrl(42, "series42.png", "2026-09-20T15:40:00.000Z"),
      after
    );
  });
});

describe("notification settings validation", () => {
  it("returns full defaults for malformed stored rows", () => {
    getDb()
      .insert(schema.keyValueStore)
      .values({
        key: "notifications",
        valueJson: '{"discord":{"enabled":true}}',
      })
      .onConflictDoUpdate({
        target: schema.keyValueStore.key,
        set: { valueJson: '{"discord":{"enabled":true}}' },
      })
      .run();
    const s = getNotificationSettings();
    assert.deepEqual(s.discord, { enabled: false, webhookUrl: "" });
    assert.equal("digest" in s, false);
    assert.equal(s.revision, 0);
  });

  it("rejects wrong shapes in parseNotificationSettings", () => {
    assert.equal(parseNotificationSettings(null), null);
    assert.equal(parseNotificationSettings({}), null);
    assert.equal(
      parseNotificationSettings({ discord: { enabled: true } }),
      null
    );
    const ok = parseNotificationSettings({
      discord: { enabled: true, webhookUrl: "https://x" },
    });
    assert.ok(ok);
  });
});

describe("provider priority updates", () => {
  it("rejects duplicate providers without losing the saved search order", async () => {
    const original = (await readJson(await api.request("/settings")))
      .priorities as string[];
    const chosen = [...original].toReversed();
    const request = (priorities: string[]) =>
      api.request("/settings/priorities", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ priorities }),
      });
    assert.equal((await request(chosen)).status, 200);
    assert.equal((await request([chosen[0], chosen[0]])).status, 400);
    assert.deepEqual(
      (await readJson(await api.request("/settings"))).priorities,
      chosen
    );
  });
});

describe("downloader settings persistence", () => {
  it("saves the submitted output directory", async () => {
    const downloadDirectory = path.join(
      process.env.HTOSHO_DATA_DIR!,
      "downloads"
    );
    const res = await api.request("/settings/downloader", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        downloadDirectory,
        format: "cbz",
        maxConcurrentDownloads: 2,
        maxImageConcurrency: 4,
        requestDelayMs: 150,
        autoSyncKavita: false,
        nhentaiApiKey: "",
        nhentaiBannedTags: [],
        hitomiBannedTags: [],
        ehentaiBannedTags: [],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(
      (await readJson(res)).settings.downloadDirectory,
      downloadDirectory
    );

    const stored = await api.request("/settings/downloader");
    assert.equal((await readJson(stored)).downloadDirectory, downloadDirectory);
  });

  it("rejects malformed and out-of-range downloader settings", async () => {
    const base = {
      downloadDirectory: path.join(process.env.HTOSHO_DATA_DIR!, "downloads"),
      format: "cbz",
      maxConcurrentDownloads: 2,
      maxImageConcurrency: 4,
      requestDelayMs: 150,
      autoSyncKavita: false,
      nhentaiApiKey: "",
      nhentaiBannedTags: [],
      hitomiBannedTags: [],
      ehentaiBannedTags: [],
    };
    assert.equal(parseDownloaderSettings({ ...base, format: "rar" }), null);
    assert.equal(
      parseDownloaderSettings({ ...base, maxConcurrentDownloads: 11 }),
      null
    );
    assert.equal(
      parseDownloaderSettings({ ...base, maxImageConcurrency: 0 }),
      null
    );
    assert.equal(
      parseDownloaderSettings({ ...base, requestDelayMs: -1 }),
      null
    );
    assert.equal(
      parseDownloaderSettings({ ...base, nhentaiBannedTags: ["ok", 42] }),
      null
    );
    assert.equal(
      parseDownloaderSettings({ ...base, hitomiBannedTags: ["ok", 42] }),
      null
    );
    assert.equal(
      parseDownloaderSettings({ ...base, ehentaiBannedTags: ["ok", 42] }),
      null
    );

    const res = await api.request("/settings/downloader", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...base, maxImageConcurrency: 1000 }),
    });
    assert.equal(res.status, 400);
  });

  it("falls back to defaults when stored downloader settings are malformed", () => {
    getDb()
      .insert(schema.keyValueStore)
      .values({
        key: "downloader",
        valueJson: JSON.stringify({
          downloadDirectory: "x",
          maxImageConcurrency: 1000,
        }),
      })
      .onConflictDoUpdate({
        target: schema.keyValueStore.key,
        set: {
          valueJson: JSON.stringify({
            downloadDirectory: "x",
            maxImageConcurrency: 1000,
          }),
        },
      })
      .run();
    assert.equal(getDownloaderSettings().maxImageConcurrency, 4);
  });
});

describe("runtime settings hooks", () => {
  it("notifies schedulers when cadence settings change", () => {
    let pollNotifications = 0;
    let watchedNotifications = 0;
    const unsubPoll = onSettingChange("poll-interval", () => {
      pollNotifications++;
    });
    const unsubWatched = onSettingChange("watched-search-interval", () => {
      watchedNotifications++;
    });
    setPollIntervalHours(3);
    setWatchedSearchIntervalMinutes(30);
    unsubPoll();
    unsubWatched();
    setPollIntervalHours(4);
    setWatchedSearchIntervalMinutes(60);
    assert.equal(pollNotifications, 1);
    assert.equal(watchedNotifications, 1);
  });

  it("clamps cadence values below the Node timer overflow limit", () => {
    setPollIntervalHours(Number.MAX_SAFE_INTEGER);
    setWatchedSearchIntervalMinutes(Number.MAX_SAFE_INTEGER);
    assert.equal(getPollIntervalHours(), MAX_POLL_INTERVAL_HOURS);
    assert.equal(
      getWatchedSearchIntervalMinutes(),
      MAX_WATCHED_SEARCH_INTERVAL_MINUTES
    );
    assert.ok(MAX_POLL_INTERVAL_HOURS * 3_600_000 <= 2_147_483_647);
    assert.ok(MAX_WATCHED_SEARCH_INTERVAL_MINUTES * 60_000 <= 2_147_483_647);
  });
});

describe("cooperative worker cancellation", () => {
  it("stops claiming work and waits for in-flight workers before rejecting", async () => {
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

  it("uses the queue cancellation sentinel for watched searches", async () => {
    addWatchedSearch("hitomi", `cancel-${Date.now()}`);
    await assert.rejects(
      () =>
        checkWatchedSearches(
          () => {},
          () => true
        ),
      JobCancelled
    );
  });
});

describe("job request validation", () => {
  it("rejects unsupported job types before enqueueing", async () => {
    assert.equal(isJobType("scan-new"), true);
    assert.equal(isJobType("not-a-job"), false);
    const res = await api.request("/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "not-a-job" }),
    });
    assert.equal(res.status, 400);
  });
});

describe("dispatcher status handling", () => {
  it("reports a bad Discord webhook as a failure, not ok", async () => {
    setNotificationSettings({
      discord: {
        enabled: true,
        webhookUrl: "https://discord.com/api/webhooks/bad",
      },
    });
    globalThis.fetch = (async () =>
      new Response("forbidden", { status: 403 })) as typeof fetch;
    const out = await testNotification();
    assert.match(out.discord, /HTTP 403/);
  });

  it("tests submitted notification settings without persisting them", async () => {
    setNotificationSettings({ discord: { enabled: false, webhookUrl: "" } });
    let requested = "";
    globalThis.fetch = (async (input) => {
      requested = String(input);
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const res = await api.request("/settings/notifications/test", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        notifications: {
          discord: {
            enabled: true,
            webhookUrl: "https://discord.com/api/webhooks/draft",
          },
        },
      }),
    });
    assert.equal(res.status, 200);
    assert.equal((await readJson(res)).discord, "ok");
    assert.equal(requested, "https://discord.com/api/webhooks/draft");
    assert.equal(getNotificationSettings().discord.enabled, false);
  });

  it("retries once after Retry-After on 429", async () => {
    setNotificationSettings({
      discord: {
        enabled: true,
        webhookUrl: "https://discord.com/api/webhooks/rate",
      },
    });
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1)
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "1" },
        });
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const out = await testNotification();
    assert.equal(out.discord, "ok");
    assert.equal(calls, 2);
  });
});

function insertJob(status: string): number {
  const res = getDb()
    .insert(schema.jobs)
    .values({ type: "scan-new", payloadJson: "{}", status })
    .run();
  return Number(res.lastInsertRowid);
}

describe("job queue fixes", () => {
  it("active() includes queued and running jobs", () => {
    const q = insertJob("queued");
    const r = insertJob("running");
    insertJob("completed");
    const ids = jobQueue.active().map((j) => j.id);
    assert.ok(ids.includes(q));
    assert.ok(ids.includes(r));
  });

  it("cancel of a just-claimed queued job falls back to the checkpoint path", () => {
    const id = insertJob("queued");
    // Simulate claimNext racing ahead: the row is running by the time cancel runs.
    getDb()
      .update(schema.jobs)
      .set({ status: "running" })
      .where(eq(schema.jobs.id, id))
      .run();
    assert.equal(jobQueue.cancel(id), true);
    assert.equal(jobQueue.isCancelRequested(id), true);
  });

  it("cancel of a finished job returns false", () => {
    const id = insertJob("completed");
    assert.equal(jobQueue.cancel(id), false);
  });
});

/** MangaDex's cover lookup with no covers, so autoMatch never retries it with backoff. */
function emptyMangaDexCovers(url: string): Response | undefined {
  if (url.startsWith("https://api.mangadex.org/cover?"))
    return Response.json({ result: "ok", response: "collection", data: [] });
  return undefined;
}

describe("autoMatch candidate dedup", () => {
  it("collapses the same title returned by repeated provider searches", async () => {
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      const covers = emptyMangaDexCovers(url);
      if (covers) return covers;
      if (url.startsWith("https://api.mangadex.org/manga?")) {
        return Response.json({
          result: "ok",
          response: "collection",
          data: [
            {
              id: "dup-1",
              attributes: {
                title: { en: "Gamma" },
                year: 2025,
                description: { en: "live desc" },
              },
              relationships: [],
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    // The full name scores nothing usable, so the fallback re-searches each
    // separator-delimited part — every search returns the same manga.
    const outcome = await autoMatch(
      { id: 1, name: "Alpha - Beta" },
      {
        providerOrder: ["mangadex"],
        credentials: {},
        enabledProviders: ["mangadex"],
      }
    );

    assert.equal(
      outcome.candidates.filter((c) => c.providerSeriesId === "dup-1").length,
      1
    );
  });

  it("breaks exact score ties by token overlap with the series name", async () => {
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      const covers = emptyMangaDexCovers(url);
      if (covers) return covers;
      if (url.startsWith("https://api.mangadex.org/manga?")) {
        return Response.json({
          result: "ok",
          response: "collection",
          data: [
            // Lower overlap listed first: must not win the 0.92 tie by position.
            {
              id: "low-1",
              attributes: {
                title: { en: "Romance 101" },
                year: 2018,
                description: { en: "d" },
              },
              relationships: [],
            },
            {
              id: "high-1",
              attributes: {
                title: {
                  en: "The Quintessential Quintuplets - A Fifth of Romance (Doujinshi)",
                },
                year: 2024,
                description: { en: "d" },
              },
              relationships: [],
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const outcome = await autoMatch(
      { id: 1, name: "A Fifth of Romance" },
      {
        providerOrder: ["mangadex"],
        credentials: {},
        enabledProviders: ["mangadex"],
      }
    );

    assert.equal(outcome.best?.providerSeriesId, "high-1");
  });
});

describe("autoMatch fallback search for compound names", () => {
  it("retries separator-delimited parts when the full name matches nothing, scoring title variants", async () => {
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      const covers = emptyMangaDexCovers(url);
      if (covers) return covers;
      if (!url.startsWith("https://api.mangadex.org/manga?"))
        throw new Error(`Unexpected fetch: ${url}`);
      // The fallback part "Aizome" surfaces the real title: no English main
      // title, only a romanized one plus an English altTitle.
      if (url.includes("title=Aizome&")) {
        return Response.json({
          result: "ok",
          response: "collection",
          data: [
            {
              id: "aizome-1",
              attributes: {
                title: { "ja-ro": "Aizome" },
                altTitles: [{ en: "Filled with LOVE" }],
                year: 2020,
                description: { en: "d" },
              },
              relationships: [],
            },
          ],
        });
      }
      // Full name and the other parts return only unrelated titles.
      return Response.json({
        result: "ok",
        response: "collection",
        data: [
          {
            id: "noise-1",
            attributes: {
              title: {
                en: "A Picky Eater Wants to Fill Her Stomach with Love",
              },
              year: 2016,
              description: { en: "d" },
            },
            relationships: [],
          },
        ],
      });
    }) as typeof fetch;

    const outcome = await autoMatch(
      { id: 1, name: "Aizome - Fill With LOVE" },
      {
        providerOrder: ["mangadex"],
        credentials: {},
        enabledProviders: ["mangadex"],
      }
    );

    assert.equal(outcome.matched, true);
    assert.equal(outcome.best?.providerSeriesId, "aizome-1");
    // The displayed title is the variant matching the folder name (romanized),
    // not the picked English altTitle ("Filled with LOVE", which alone scores
    // below threshold).
    assert.equal(outcome.best?.title, "Aizome");
  });

  it("splits compound names into search parts", () => {
    assert.deepEqual(titleSearchParts("Aizome - Fill With LOVE"), [
      "Aizome",
      "Fill With LOVE",
    ]);
    assert.deepEqual(titleSearchParts("Title: Subtitle"), [
      "Title",
      "Subtitle",
    ]);
    assert.deepEqual(titleSearchParts("Houkai Kazoku | Dysfunctional Family"), [
      "Houkai Kazoku",
      "Dysfunctional Family",
    ]);
    assert.deepEqual(titleSearchParts("Plain Title"), ["Plain Title"]);
    // Short parts are dropped; the list is capped at three.
    assert.deepEqual(titleSearchParts("x - Aizome"), ["Aizome"]);
    assert.deepEqual(titleSearchParts("Alpha - Beta - Gamma - Delta"), [
      "Alpha",
      "Beta",
      "Gamma",
    ]);
  });

  it("finds Houkai Kazoku through a pipe-separated alias when the full search returns another work", async () => {
    const queries: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const covers = emptyMangaDexCovers(String(input));
      if (covers) return covers;
      const url = new URL(String(input));
      assert.equal(url.origin + url.pathname, "https://api.mangadex.org/manga");
      const query = url.searchParams.get("title")!;
      queries.push(query);
      const data =
        query === "Houkai Kazoku"
          ? [
              {
                id: "8b05c633-d42c-443f-a75b-e0e44c5b09f6",
                attributes: {
                  title: { en: "Kazoku Soukanzu" },
                  altTitles: [
                    { "ja-ro": "Houkai Kazoku" },
                    { "ja-ro": "Ketsuen" },
                    { en: "Hankouki" },
                  ],
                },
                relationships: [],
              },
            ]
          : [
              {
                id: "3e6911b1-7294-4cfe-bff0-81e9ca0be8b6",
                attributes: { title: { en: "Daraku Kazokuron" } },
                relationships: [],
              },
            ];
      return Response.json({ data });
    }) as typeof fetch;
    const outcome = await autoMatch(
      { id: 1, name: "Houkai Kazoku | Dysfunctional Family" },
      {
        providerOrder: ["mangadex"],
        credentials: {},
        enabledProviders: ["mangadex"],
      }
    );
    assert.equal(outcome.matched, true);
    assert.equal(
      outcome.best?.providerSeriesId,
      "8b05c633-d42c-443f-a75b-e0e44c5b09f6"
    );
    assert.equal(outcome.best?.title, "Houkai Kazoku");
    assert.ok(queries.includes("Houkai Kazoku"));
    assert.equal(
      queries.includes("Dysfunctional Family"),
      false,
      "background matching exits fallback parts once threshold is met"
    );
  });

  it("exits compound fallback parts early at >= 0.97 in searchAll mode and still checks later parts below that bar", async () => {
    const highQueries: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const covers = emptyMangaDexCovers(String(input));
      if (covers) return covers;
      const query = new URL(String(input)).searchParams.get("title") ?? "";
      highQueries.push(query);
      if (query === "Exact First Part") {
        return Response.json({
          data: [
            {
              id: "exact-1",
              attributes: {
                title: { en: "Exact First Part - Unused Subtitle" },
              },
              relationships: [],
            },
          ],
        });
      }
      return Response.json({ data: [] });
    }) as typeof fetch;

    const high = await autoMatch(
      { id: 1, name: "Exact First Part - Unused Subtitle" },
      {
        providerOrder: ["mangadex"],
        credentials: {},
        enabledProviders: ["mangadex"],
        searchAll: true,
      }
    );
    assert.equal(high.matched, true);
    assert.equal(high.best?.score, 1);
    assert.ok(highQueries.includes("Exact First Part"));
    assert.equal(highQueries.includes("Unused Subtitle"), false);

    // When part 1 only hits below 0.97, searchAll continues to part 2.
    const lowQueries: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const covers = emptyMangaDexCovers(String(input));
      if (covers) return covers;
      const query = new URL(String(input)).searchParams.get("title") ?? "";
      lowQueries.push(query);
      if (query === "First Segment") {
        return Response.json({
          data: [
            {
              id: "partial-1",
              attributes: { title: { en: "First Segment" } },
              relationships: [],
            },
          ],
        });
      }
      if (query === "Second Segment") {
        return Response.json({
          data: [
            {
              id: "exact-2",
              attributes: {
                title: { en: "First Segment - Second Segment" },
              },
              relationships: [],
            },
          ],
        });
      }
      return Response.json({ data: [] });
    }) as typeof fetch;

    const low = await autoMatch(
      { id: 2, name: "First Segment - Second Segment" },
      {
        providerOrder: ["mangadex"],
        credentials: {},
        enabledProviders: ["mangadex"],
        searchAll: true,
      }
    );
    assert.equal(low.best?.providerSeriesId, "exact-2");
    assert.ok(lowQueries.includes("First Segment"));
    assert.ok(lowQueries.includes("Second Segment"));
  });
});

const mangaDexFinds = (data: unknown[]) => {
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    const covers = emptyMangaDexCovers(url);
    if (covers) return covers;
    if (url.startsWith("https://api.mangadex.org/manga?"))
      return Response.json({ result: "ok", response: "collection", data });
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
};
const matchOnMangaDex = (name: string) =>
  autoMatch(
    { id: 1, name },
    {
      providerOrder: ["mangadex"],
      credentials: {},
      enabledProviders: ["mangadex"],
    }
  );

describe("autoMatch titles outside the Latin alphabet", () => {
  it("scores a title by its own letters, whatever the script", () => {
    for (const title of [
      "琥珀の郵便局",
      "ソラギツネ",
      "주황빛 우체국",
      "Янтарный почтальон",
      "琥珀郵局",
    ])
      assert.equal(titleScore(title, title), 1, title);
    // Width and composed forms of the same letters are one title.
    assert.equal(titleScore("ﾏﾒﾊﾞｽ", "マメバス"), 1);
    assert.equal(titleScore("琥珀の郵便局　第２巻", "琥珀の郵便局 第2巻"), 1);
    assert.equal(titleScore("琥珀の郵便局 Vol. 3", "琥珀の郵便局"), 1);
    for (const [one, other] of [
      ["琥珀の郵便局", "青空時計"],
      ["ソラギツネ", "マメバス"],
      ["주황빛 우체국", "푸른 시계탑"],
    ])
      assert.ok(
        titleScore(one, other) < AUTO_MATCH_THRESHOLD,
        `${one} / ${other}: ${titleScore(one, other)}`
      );
    // Latin titles compare as before.
    assert.equal(titleScore("Café Story Vol. 2", "Cafe Story (12)"), 1);
    assert.equal(titleScore("The Girl's Story!", "girls story"), 1);
  });

  it("matches a series named in its own script to the candidate carrying that title", async () => {
    mangaDexFinds([
      {
        id: "clock",
        attributes: {
          title: { en: "Sky Clock" },
          altTitles: [{ ja: "青空時計" }],
          originalLanguage: "ja",
        },
        relationships: [],
      },
      {
        id: "post",
        attributes: {
          title: { en: "Amber Post Office" },
          altTitles: [{ ja: "琥珀の郵便局" }],
          originalLanguage: "ja",
        },
        relationships: [],
      },
    ]);
    const outcome = await matchOnMangaDex("琥珀の郵便局");
    assert.equal(outcome.matched, true);
    assert.equal(outcome.best?.providerSeriesId, "post");
    assert.equal(outcome.best?.score, 1);
    assert.equal(outcome.best?.title, "琥珀の郵便局");
    const other = outcome.candidates.find(
      (candidate) => candidate.providerSeriesId === "clock"
    );
    assert.ok(other && other.score < 0.2, String(other?.score));
  });

  it("does not match through the few Latin letters such a name also has", async () => {
    mangaDexFinds([
      {
        id: "quartz",
        attributes: { title: { en: "Re:Quartz" }, originalLanguage: "ja" },
        relationships: [],
      },
    ]);
    const outcome = await matchOnMangaDex("北風旅団 re");
    assert.equal(outcome.matched, false);
  });
});

const mangaDexEntry = (id: string, en: string, alt?: string) => ({
  id,
  attributes: {
    title: { en },
    altTitles: alt ? [{ "ja-ro": alt }] : [],
    originalLanguage: "ja",
  },
  relationships: [],
});

describe("autoMatch between parts of a series", () => {
  const jojo = "JoJo's Bizarre Adventure";

  it("picks the named part whatever order the provider lists them in", async () => {
    const found = [
      mangaDexEntry("part-7", `${jojo} Part 7`),
      mangaDexEntry("series", jojo),
      mangaDexEntry("part-4", `${jojo} Part 4`),
    ];
    for (const list of [found, found.toReversed()]) {
      mangaDexFinds(list);
      const part = await matchOnMangaDex(`${jojo} Part 4`);
      assert.equal(part.best?.providerSeriesId, "part-4");
      assert.equal(part.bestTitles?.partNumbers, "same");
      assert.deepEqual(part.equallyGood, []);

      const series = await matchOnMangaDex(jojo);
      assert.equal(series.best?.providerSeriesId, "series");
      assert.deepEqual(series.equallyGood, []);
    }
  });

  it("compares ties by the alternate title closest to the series name", async () => {
    const found = [
      mangaDexEntry("series", jojo),
      mangaDexEntry("part-4", jojo, `${jojo} Part 4`),
    ];
    for (const list of [found, found.toReversed()]) {
      mangaDexFinds(list);
      const { best } = await matchOnMangaDex(`${jojo} Part 4`);
      assert.equal(best?.providerSeriesId, "part-4");
      assert.equal(best?.title, `${jojo} Part 4`);
    }
  });

  it("reports the candidates that are as good as the best one", async () => {
    mangaDexFinds([
      mangaDexEntry("one", "Monster"),
      mangaDexEntry("two", "Monster"),
      mangaDexEntry("musume", "Monster Musume"),
    ]);
    const outcome = await matchOnMangaDex("Monster");
    assert.equal(outcome.best?.providerSeriesId, "one");
    assert.equal(outcome.best?.score, 1);
    assert.deepEqual(
      outcome.equallyGood.map((candidate) => candidate.providerSeriesId),
      ["two"]
    );
  });
});

describe("AniList provider fixes", () => {
  it("queries Media by id without a MANGA type filter (NOVEL works)", async () => {
    let capturedQuery = "";
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      capturedQuery = String(body.query ?? "");
      return Response.json({
        data: {
          Media: {
            id: 42,
            title: { romaji: "Some Novel" },
            format: "NOVEL",
            coverImage: {},
            description: "<p>a novel</p>",
            averageScore: 80,
            startDate: { year: 2020 },
            genres: [],
            tags: [],
            studios: null,
            status: "FINISHED",
          },
        },
      });
    }) as typeof fetch;

    const meta = await anilistProvider.getSeriesMetadata("42");
    assert.ok(
      !capturedQuery.includes("type: MANGA"),
      "query must not hardcode the MANGA type"
    );
    assert.equal(meta.title, "Some Novel");
  });

  it("surfaces GraphQL errors instead of returning empty results", async () => {
    globalThis.fetch = (async () =>
      Response.json({
        errors: [{ message: 'Field "foo" is not defined on type "Query"' }],
      })) as typeof fetch;
    await assert.rejects(
      () => anilistProvider.search("anything"),
      /GraphQL error/
    );
  });
});

const u = (url: string): string =>
  Buffer.from(url, "utf8").toString("base64url");

describe("media proxy allowlist", () => {
  const app = mediaRouter();

  it("rejects non-allowlisted hosts and IP literals", async () => {
    globalThis.fetch = (async () => new Response("x")) as typeof fetch;
    assert.equal(
      (
        await app.request(
          `/media?u=${u("http://169.254.169.254/latest/meta-data")}`
        )
      ).status,
      400
    );
    assert.equal(
      (await app.request(`/media?u=${u("https://evil.example.com/x.png")}`))
        .status,
      400
    );
    assert.equal((await app.request("/media?u=not-base64!!")).status, 400);
  });

  it("proxies allowlisted CDN hosts", async () => {
    globalThis.fetch = (async () =>
      new Response("fakeimg", {
        status: 200,
        headers: { "content-type": "image/png" },
      })) as typeof fetch;
    const res = await app.request(
      `/media?u=${u("https://a1.gold-usergeneratedcontent.net/b1/abc.avif")}`
    );
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "fakeimg");
  });

  it("does not follow redirects to disallowed hosts", async () => {
    const fetched: string[] = [];
    // The disallowed host would serve a valid image: only the redirect check can turn this into a 502.
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      fetched.push(url);
      if (url.startsWith("https://evil.example.com/"))
        return new Response(
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          { status: 200, headers: { "content-type": "image/png" } }
        );
      return new Response(null, {
        status: 302,
        headers: { location: "https://evil.example.com/x.png" },
      });
    }) as typeof fetch;
    const res = await app.request(
      `/media?u=${u("https://uploads.mangadex.org/covers/abc/redirect-to-evil.png")}`
    );
    assert.equal(res.status, 502);
    assert.deepEqual(fetched, [
      "https://uploads.mangadex.org/covers/abc/redirect-to-evil.png",
    ]);
  });

  it("mediaProxyUrl produces a base64url target", () => {
    const proxied = mediaProxyUrl(
      "https://uploads.mangadex.org/covers/abc/1.png"
    );
    assert.equal(
      Buffer.from(proxied.slice("/media?u=".length), "base64url").toString(
        "utf8"
      ),
      "https://uploads.mangadex.org/covers/abc/1.png"
    );
  });
});
