import { dataDir } from "./helpers/dataDir.js";
import assert from "node:assert/strict";
import path from "node:path";
import { afterEach, describe, it, test } from "node:test";
import { readJson, sendJson } from "./helpers/json.js";

const { initDb, getDb, schema } = await import("../src/db/index.js");
const { api } = await import("../src/routes/api.js");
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
  setDoujinFeatures,
  setNotificationSettings,
  setPollIntervalHours,
  setWatchedSearchIntervalMinutes,
} = await import("../src/services/settings.js");

initDb();
setDoujinFeatures(true);

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function put(id: string, body: unknown) {
  return sendJson(api, "PUT", `/providers/${id}`, body);
}

test("saving Metadata Provider credentials answers with the updated provider", async () => {
  const response = await put("myanimelist", {
    credentials: { clientId: "client-123" },
  });
  assert.equal(response.status, 200);
  const body = await readJson(response);
  assert.equal(body.ok, true);
  assert.equal(body.provider.id, "myanimelist");
  assert.equal(body.provider.hasCredentials, true);
  assert.deepEqual(body.provider.credentials, { clientId: "client-123" });
  assert.deepEqual(body.provider.credentialFields, [
    { key: "clientId", label: "Client ID" },
  ]);

  // The reply matches what a full providers read would show for that entry.
  const list = await readJson(await api.request("/providers"));
  assert.deepEqual(
    list.find((p: { id: string }) => p.id === "myanimelist"),
    body.provider
  );
});

test("turning a Metadata Provider off answers with its new state and keeps its credentials", async () => {
  const response = await put("myanimelist", { enabled: false });
  assert.equal(response.status, 200);
  const body = await readJson(response);
  assert.equal(body.provider.enabled, false);
  assert.deepEqual(body.provider.credentials, { clientId: "client-123" });
});

test("clearing Metadata Provider credentials reports no saved credentials", async () => {
  const body = await readJson(
    await put("myanimelist", { credentials: { clientId: "" } })
  );
  assert.equal(body.provider.hasCredentials, false);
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
      sendJson(api, "PUT", "/settings/priorities", { priorities });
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
    const downloadDirectory = path.join(dataDir, "downloads");
    const res = await sendJson(api, "PUT", "/settings/downloader", {
      downloadDirectory,
      format: "cbz",
      maxConcurrentDownloads: 2,
      maxImageConcurrency: 4,
      requestDelayMs: 150,
      nhentaiApiKey: "",
      nhentaiBannedTags: [],
      hitomiBannedTags: [],
      ehentaiBannedTags: [],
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
      downloadDirectory: path.join(dataDir, "downloads"),
      format: "cbz",
      maxConcurrentDownloads: 2,
      maxImageConcurrency: 4,
      requestDelayMs: 150,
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

    const res = await sendJson(api, "PUT", "/settings/downloader", {
      ...base,
      maxImageConcurrency: 1000,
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
    const res = await sendJson(api, "PUT", "/settings/notifications/test", {
      notifications: {
        discord: {
          enabled: true,
          webhookUrl: "https://discord.com/api/webhooks/draft",
        },
      },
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
