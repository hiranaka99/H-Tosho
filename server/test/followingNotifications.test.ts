import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { DoujinSearchResult } from "../src/downloader/types.js";

process.env.HTOSHO_DATA_DIR = mkdtempSync(
  path.join(tmpdir(), "htosho-following-notifications-")
);
const { getDb, schema } = await import("../src/db/index.js");
const {
  addWatchedSearch,
  getWatchedSearch,
  updateWatchedSearch,
  checkWatchedSearches,
  listGalleryFeed,
} = await import("../src/services/watchedSearches.js");
const {
  getNotificationSettings,
  setDoujinFeatures,
  setNotificationSettings,
  NotificationSettingsConflict,
} = await import("../src/services/settings.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { api: settingsApi } = await import("../src/routes/api/settings.js");
const { api: watchedApi } = await import("../src/routes/api/watched.js");
const { jobQueue } = await import("../src/jobs/queue.js");
const { runJob } = await import("../src/jobs/executor.js");
const original = doujinProviders.hitomi;
let galleries: DoujinSearchResult[] = [];
let requests: { url: string; body: string }[] = [];
let response = () => Promise.resolve(Response.json({ id: "discord-receipt" }));
let logged: string[] = [];
const log = (_level: string, message: string) => {
  logged.push(message);
};
const check = (ids?: number[]) =>
  checkWatchedSearches(log, undefined, undefined, ids ? { watchIds: ids } : {});
const gallery = (id: string): DoujinSearchResult => ({
  source: "hitomi",
  galleryId: id,
  title: `Gallery ${id}`,
  tags: [],
  artists: [],
});

beforeEach((context) => {
  // beforeEach runs once per test, so its context is that test's TestContext.
  const t = context as TestContext;
  const db = getDb();
  setDoujinFeatures(true);
  for (const table of [
    schema.watchedSearchNew,
    schema.watchedSearchSeen,
    schema.watchedSearches,
    schema.watchedSearchFolders,
  ])
    db.delete(table).run();
  galleries = [];
  requests = [];
  logged = [];
  response = () => Promise.resolve(Response.json({ id: "discord-receipt" }));
  t.mock.method(
    globalThis,
    "fetch",
    async (url: unknown, init?: RequestInit) => {
      requests.push({ url: String(url), body: String(init?.body) });
      return response();
    }
  );
  setNotificationSettings({
    discord: {
      enabled: true,
      webhookUrl: "https://discord.test/webhook/fixture",
    },
  });
  doujinProviders.hitomi = {
    ...original,
    async search() {
      return galleries;
    },
    async getGallery() {
      throw new Error("Notification checks must not acquire galleries");
    },
  };
});
after(() => {
  doujinProviders.hitomi = original;
});

test("new finds notify Discord directly once across overlapping watches, with both labels", async () => {
  const a = addWatchedSearch("hitomi", "artist:a"),
    b = addWatchedSearch("hitomi", "artist:b");
  await check();
  assert.equal(requests.length, 0, "first checks seed silently");
  galleries = [gallery("new")];
  const result = await check();
  assert.equal(result.checked, 2);
  assert.equal(result.notified, 1);
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /wait=true/);
  assert.match(requests[0].body, /artist:a, artist:b/);
  assert.equal(listGalleryFeed().total, 1);
  assert.equal((await check()).notified, 0);
  const later = addWatchedSearch("hitomi", "artist:later");
  galleries = [];
  await check([later.id]);
  galleries = [gallery("new")];
  await check([later.id]);
  assert.equal(
    requests.length,
    1,
    "a later watch cannot resend the same gallery"
  );
  assert.ok(getWatchedSearch(a.id));
  assert.ok(getWatchedSearch(b.id));
});

test("a gallery address with brackets or spaces still makes one whole Discord link", async () => {
  addWatchedSearch("hitomi", "artist:a");
  await check();
  galleries = [
    {
      ...gallery("new"),
      url: "https://hitomi.la/doujinshi/title (c99) english-1.html",
    },
  ];
  await check();
  assert.equal(requests.length, 1);
  const body = JSON.parse(requests[0].body) as {
    embeds: { description: string }[];
  };
  assert.ok(
    body.embeds[0].description.includes(
      "[Gallery new](https://hitomi.la/doujinshi/title%20%28c99%29%20english-1.html)"
    ),
    body.embeds[0].description
  );
});

test("paused and in-app watches retain discoveries without Discord sends", async () => {
  const a = addWatchedSearch("hitomi", "artist:paused"),
    b = addWatchedSearch("hitomi", "artist:in-app");
  await check();
  updateWatchedSearch(a.id, { expectedRevision: a.revision, paused: true });
  updateWatchedSearch(b.id, {
    expectedRevision: b.revision,
    notificationMode: "in-app",
  });
  galleries = [gallery("silent")];
  assert.equal((await check([a.id, b.id])).notified, 0);
  assert.equal(requests.length, 0);
  assert.equal(listGalleryFeed().total, 1);
});

for (const outcome of ["failed", "unknown"] as const)
  test(`${outcome} Discord sends preserve discoveries and report a separate Task outcome`, async () => {
    const watch = addWatchedSearch("hitomi", "artist:failure");
    await check();
    response = () =>
      Promise.resolve(
        new Response(null, { status: outcome === "failed" ? 403 : 204 })
      );
    galleries = [gallery("failure")];
    const messages: string[] = [];
    const result = await checkWatchedSearches((_level, message) =>
      messages.push(message)
    );
    assert.equal(result.checked, 1);
    assert.equal(result.failed, 0);
    assert.equal(result.notified, 0);
    assert.equal(result.notificationFailed, outcome === "failed" ? 1 : 0);
    assert.equal(result.notificationUnknown, outcome === "unknown" ? 1 : 0);
    assert.equal(listGalleryFeed().total, 1);
    assert.equal(getWatchedSearch(watch.id)!.lastError, null);
    assert.ok(
      messages.some((message) =>
        message.includes(
          outcome === "failed" ? "notification failed" : "delivery uncertain"
        )
      )
    );
    await check();
    assert.equal(
      requests.length,
      1,
      "completed attempts are never silently replayed"
    );
  });

test("Discord enablement, draft testing and settings revisions remain available without digest APIs", async () => {
  const settings = getNotificationSettings();
  assert.equal("digest" in settings, false);
  const tested = await settingsApi.request("/settings/notifications/test", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ notifications: settings }),
  });
  assert.deepEqual(await tested.json(), { discord: "ok" });
  assert.deepEqual(
    getNotificationSettings(),
    settings,
    "testing does not save a draft"
  );
  assert.throws(
    () => setNotificationSettings(settings, settings.revision - 1),
    NotificationSettingsConflict
  );
  const removed = await settingsApi.request("/settings/notifications", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      notifications: {
        ...settings,
        digest: { time: "09:00", timezone: "UTC" },
      },
      expectedRevision: settings.revision,
    }),
  });
  assert.equal(removed.status, 400);
  assert.equal((await watchedApi.request("/watched-deliveries")).status, 404);
  const watch = addWatchedSearch("hitomi", "artist:no-digest");
  assert.throws(
    () =>
      updateWatchedSearch(watch.id, {
        expectedRevision: watch.revision,
        notificationMode: "digest" as never,
      }),
    /Invalid notification mode/
  );
});

test("disabled Discord never replays finds when it is enabled again", async () => {
  const watch = addWatchedSearch("hitomi", "artist:disabled");
  await check();
  setNotificationSettings({ discord: { enabled: false, webhookUrl: "" } });
  galleries = [gallery("while-disabled")];
  await check();
  setNotificationSettings({
    discord: {
      enabled: true,
      webhookUrl: "https://discord.test/webhook/fixture",
    },
  });
  assert.equal((await check()).notified, 0);
  galleries.push(gallery("after-enabled"));
  assert.equal((await check()).notified, 1);
  assert.equal(requests.length, 1);
  assert.equal(getWatchedSearch(watch.id)!.seenCount, 2);
});

test("a failed Discord webhook call cancels its unread response body", async () => {
  addWatchedSearch("hitomi", "artist:unread-body");
  await check();
  let cancelled = 0;
  response = () =>
    Promise.resolve(
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode("rate limited"));
          },
          cancel() {
            cancelled++;
          },
        }),
        { status: 500 }
      )
    );
  galleries = [gallery("unread")];
  const result = await check();
  assert.equal(result.notificationFailed, 1);
  assert.equal(cancelled, 1, "the connection is released");
});

const rateLimited = (retryAfter: string) =>
  new Response(null, { status: 429, headers: { "retry-after": retryAfter } });
/** Let pending work run, without advancing the mocked timers, until `done`. */
async function until(done: () => boolean) {
  for (let turn = 0; turn < 1_000; turn++) {
    if (done()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail("The expected state was never reached");
}
const sentTitles = () =>
  requests.map((request) => /Gallery \w+/.exec(request.body)?.[0]);

test("a rate limit delays the alerts that arrive together and every find still arrives once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  addWatchedSearch("hitomi", "artist:burst");
  await check();
  galleries = [gallery("one"), gallery("two"), gallery("three")];
  let refusals = 1;
  response = () =>
    Promise.resolve(
      requests.length === 2 && refusals-- > 0
        ? rateLimited("400")
        : Response.json({ id: "discord-receipt" })
    );
  const pending = check();
  await until(() => requests.length === 2);
  await until(() => logged.some((message) => /Discord asked/.test(message)));
  t.mock.timers.tick(399_999);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests.length, 2, "nothing is sent before Discord allows it");
  t.mock.timers.tick(1);
  const result = await pending;
  assert.equal(result.notified, 3);
  assert.equal(result.notificationFailed, 0);
  const [first, refused, ...rest] = sentTitles();
  assert.equal(rest[0], refused, "the refused alert is the one sent again");
  assert.equal(rest.length, 2);
  assert.deepEqual(
    new Set([first, ...rest]),
    new Set(["Gallery one", "Gallery two", "Gallery three"]),
    "Discord accepted each find once"
  );
  assert.equal((await check()).notified, 0);
  assert.equal(requests.length, 4);
});

test("an alert Discord keeps refusing is retried three times, reported, and never sent later", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  addWatchedSearch("hitomi", "artist:refused");
  await check();
  galleries = [gallery("refused")];
  response = () => Promise.resolve(rateLimited("2"));
  const pending = check();
  for (let waits = 1; waits <= 3; waits++) {
    await until(
      () => logged.filter((line) => /Discord asked/.test(line)).length === waits
    );
    assert.equal(requests.length, waits);
    t.mock.timers.tick(2_000);
  }
  const result = await pending;
  assert.equal(requests.length, 4);
  assert.equal(result.notified, 0);
  assert.equal(result.notificationFailed, 1);
  assert.equal(result.notificationUnknown, 0);
  assert.ok(
    logged.some((line) =>
      /notification failed for Gallery refused: Discord webhook HTTP 429/.test(
        line
      )
    )
  );
  assert.equal(listGalleryFeed().total, 1);
  response = () => Promise.resolve(Response.json({ id: "discord-receipt" }));
  await check();
  assert.equal(requests.length, 4);
});

test("a retry that Discord may have accepted is not sent again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  addWatchedSearch("hitomi", "artist:ambiguous");
  await check();
  galleries = [gallery("ambiguous")];
  response = () =>
    requests.length === 1
      ? Promise.resolve(rateLimited("2"))
      : Promise.reject(new Error("connection lost"));
  const pending = check();
  await until(() => logged.some((line) => /Discord asked/.test(line)));
  t.mock.timers.tick(2_000);
  const result = await pending;
  assert.equal(requests.length, 2);
  assert.equal(result.notificationUnknown, 1);
});

test("pausing a watch while Discord makes the check wait stops its remaining alerts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const watch = addWatchedSearch("hitomi", "artist:pause-in-wait");
  await check();
  galleries = [gallery("one"), gallery("two")];
  response = () =>
    Promise.resolve(
      requests.length === 1
        ? rateLimited("2")
        : Response.json({ id: "discord-receipt" })
    );
  const pending = check();
  await until(() => logged.some((line) => /Discord asked/.test(line)));
  updateWatchedSearch(watch.id, {
    expectedRevision: getWatchedSearch(watch.id)!.revision,
    paused: true,
  });
  t.mock.timers.tick(2_000);
  await pending;
  assert.equal(new Set(sentTitles()).size, 1, "the second find stays in-app");
  assert.equal(listGalleryFeed().total, 2);
});

test("cancelling the Task ends the wait for Discord at once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  jobQueue.registerHandler(runJob);
  const watch = addWatchedSearch("hitomi", "artist:cancel-wait");
  await check();
  galleries = [gallery("one"), gallery("two")];
  response = () => Promise.resolve(rateLimited("3600"));
  const id = jobQueue.enqueue("check-watched-searches", {
    watchIds: [watch.id],
  });
  await until(() =>
    jobQueue.logs(id).some((line) => /Discord asked.* 3600s/.test(line.message))
  );
  jobQueue.cancel(id);
  // The clock never moves: only the cancellation can end the wait.
  await until(() => jobQueue.get(id)?.status === "cancelled");
  assert.equal(requests.length, 1);
  assert.equal(listGalleryFeed().total, 2, "the finds stay in Following");
});
