import "./helpers/dataDir.js";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { SeriesMetadata } from "../src/providers/types.js";

const { initDb, getDb, schema, pruneDatabase } =
  await import("../src/db/index.js");
const {
  setKavitaConnection,
  setTitleLanguage,
  setProviderSetting,
  setNotificationSettings,
  getNotificationSettings,
} = await import("../src/services/settings.js");
const { getProvider } = await import("../src/providers/registry.js");
const { refreshMatchedSeries, listMatchUpdates, dismissMatchUpdate } =
  await import("../src/services/matchRefresh.js");
const { saveFieldPolicy, getFieldPolicy } =
  await import("../src/services/fieldPolicies.js");
const { diffMatchedMetadata, matchedMetadataProjection } =
  await import("../src/contracts/matchUpdates.js");
const { api } = await import("../src/routes/api.js");
const { JobCancelled } = await import("../src/jobs/lifecycle.js");
initDb();

const provider = getProvider("anilist")!;
const originals = {
  search: provider.search,
  meta: provider.getSeriesMetadata,
  batch: provider.getSeriesMetadataBatch,
  fetch: globalThis.fetch,
};
const base = (overrides: Partial<SeriesMetadata> = {}): SeriesMetadata => ({
  providerId: "anilist",
  providerSeriesId: "100",
  title: "Sample Series",
  titleOptions: ["Sample Series", "Sanpuru"],
  summary: "A summary.",
  genres: ["Drama"],
  tags: ["School"],
  writers: ["Writer A"],
  artists: ["Artist A"],
  year: 2020,
  status: "ONGOING",
  language: "ja",
  url: "https://anilist.co/manga/100",
  coverUrl: "https://img.test/100.jpg",
  ...overrides,
});
let latest: Record<string, SeriesMetadata>;
let metadataReads: string[];
let discordPosts: string[];
const refresh = () =>
  refreshMatchedSeries({ checkCancelled() {}, progress() {}, log() {} });
const match = (
  seriesId: number,
  meta: SeriesMetadata,
  providerSeriesId = meta.providerSeriesId
) =>
  getDb()
    .insert(schema.seriesMatches)
    .values({
      kavitaSeriesId: seriesId,
      status: "matched",
      providerId: "anilist",
      providerSeriesId,
      confirmed: true,
      matchScore: 0.93,
      metadataJson: JSON.stringify(meta),
    })
    .onConflictDoUpdate({
      target: schema.seriesMatches.kavitaSeriesId,
      set: {
        providerSeriesId,
        metadataJson: JSON.stringify(meta),
        status: "matched",
      },
    })
    .run();

beforeEach(() => {
  const db = getDb();
  setKavitaConnection({ baseUrl: "https://kavita.test", apiKey: "test" });
  for (const table of [
    schema.matchUpdates,
    schema.seriesMatches,
    schema.seriesFieldPolicies,
    schema.jobs,
    schema.matchRefreshSchedule,
  ])
    db.delete(table).run();
  for (const id of ["anilist", "mangadex", "myanimelist"])
    setProviderSetting(id, { enabled: id === "anilist" });
  latest = {};
  metadataReads = [];
  discordPosts = [];
  provider.search = async () => {
    throw new Error("A refresh must never search for candidates");
  };
  provider.getSeriesMetadataBatch = undefined;
  provider.getSeriesMetadata = async (id) => {
    metadataReads.push(id);
    if (!latest[id]) throw new Error("not found");
    return structuredClone(latest[id]);
  };
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://discord.test/")) {
      discordPosts.push(String(init?.body));
      return new Response(null, { status: 204 });
    }
    if (url.endsWith("/Library/libraries"))
      return Response.json([{ id: 1, name: "Manga", type: 0 }]);
    if (url.includes("/Series/all-v2"))
      return Response.json([
        { id: 1, libraryId: 1, name: "Sample Series", coverImage: "c1.jpg" },
        { id: 2, libraryId: 1, name: "Quiet Series", coverImage: "c2.jpg" },
      ]);
    throw new Error(
      `A refresh must not write to Kavita or read anything else: ${url}`
    );
  }) as typeof fetch;
});
afterEach(() => {
  provider.search = originals.search;
  provider.getSeriesMetadata = originals.meta;
  provider.getSeriesMetadataBatch = originals.batch;
  globalThis.fetch = originals.fetch;
  const current = getNotificationSettings();
  if (current.discord.enabled)
    setNotificationSettings({ discord: { enabled: false, webhookUrl: "" } });
});

test("only a change to the exact matched candidate is reported, and nothing is searched or written", async () => {
  match(1, base());
  match(
    2,
    base({
      providerSeriesId: "200",
      title: "Quiet Series",
      titleOptions: ["Quiet Series"],
    }),
    "200"
  );
  latest = {
    100: base({ status: "COMPLETED", tags: ["School", "Time Skip"] }),
    200: base({
      providerSeriesId: "200",
      title: "Quiet Series",
      titleOptions: ["Quiet Series"],
    }),
  };
  const result = await refresh();
  assert.deepEqual(result, {
    processed: 2,
    updates: 1,
    unchanged: 1,
    failed: 0,
    skipped: 0,
  });
  assert.deepEqual(metadataReads.toSorted(), ["100", "200"]);
  const [update] = listMatchUpdates();
  assert.equal(update.seriesId, 1);
  assert.equal(update.providerSeriesId, "100");
  assert.equal(update.score, 0.93);
  assert.deepEqual(
    update.changes.map((change) => change.summary),
    ["1 new tag (Time Skip)", "Status: Ongoing → Completed"]
  );
  const body = (await (await api.request("/home/updates")).json()) as {
    items: { cover: string }[];
  };
  assert.equal(body.items[0].cover, "/api/kavita/series/1/cover?v=c1.jpg");
});

test("a fresh AniList cover supersedes stale volume data in a previous update", async () => {
  match(1, base());
  latest[100] = base({ volumeCovers: [{ number: 1, url: "old.jpg" }] });
  await refresh();
  latest[100] = base({ coverUrl: "https://img.test/new.jpg" });
  await refresh();
  const [update] = listMatchUpdates();
  assert.equal(update.candidateCoverUrl, "https://img.test/new.jpg");
  assert.deepEqual(
    update.changes.map((change) => change.field),
    ["cover"]
  );
});

test("an alternative title chosen at apply time is not mistaken for a provider change", async () => {
  match(1, base({ title: "Sanpuru" }));
  latest = { 100: base() };
  await refresh();
  assert.equal(listMatchUpdates().length, 0);
});

test("protected fields never alert, and protecting a field resolves a waiting update", async () => {
  match(1, base());
  latest = { 100: base({ summary: "A rewritten summary." }) };
  await refresh();
  assert.equal(listMatchUpdates().length, 1);
  await saveFieldPolicy(1, ["summary"], getFieldPolicy(1).revision);
  assert.equal(
    listMatchUpdates().length,
    0,
    "The waiting update resolves once its only field is protected"
  );
  await refresh();
  assert.equal(getDb().select().from(schema.matchUpdates).all().length, 0);
});

test("applying the update, or matching a different candidate, resolves it", async () => {
  match(1, base());
  latest = { 100: base({ coverUrl: "https://img.test/100-new.jpg" }) };
  await refresh();
  assert.equal(listMatchUpdates()[0].changes[0].summary, "New cover");
  match(1, latest[100]);
  assert.equal(
    listMatchUpdates().length,
    0,
    "Apply & Sync stores the new metadata, which clears the update"
  );

  match(1, base());
  await refresh();
  assert.equal(listMatchUpdates().length, 1);
  match(1, base({ providerSeriesId: "300" }), "300");
  assert.equal(
    listMatchUpdates().length,
    0,
    "A rematch to another candidate is not an update of the old one"
  );
});

test("a dismissed update stays hidden until the provider changes again", async () => {
  match(1, base());
  latest = { 100: base({ status: "HIATUS" }) };
  await refresh();
  assert.equal(dismissMatchUpdate(1, true), true);
  assert.equal(listMatchUpdates().length, 0);
  await refresh();
  assert.equal(
    listMatchUpdates().length,
    0,
    "The same provider state stays dismissed"
  );
  latest[100] = base({ status: "COMPLETED" });
  await refresh();
  assert.deepEqual(
    listMatchUpdates()[0].changes.map((change) => change.summary),
    ["Status: Ongoing → Completed"]
  );
  assert.equal(dismissMatchUpdate(1, true), true);
  assert.equal(dismissMatchUpdate(1, false), true);
  assert.equal(listMatchUpdates().length, 1, "Undo brings it back");
});

test("an update dismissed while a refresh is still reading the Metadata Provider stays dismissed", async () => {
  match(1, base());
  latest = { 100: base({ status: "HIATUS" }) };
  await refresh();
  assert.equal(listMatchUpdates().length, 1);

  const read = provider.getSeriesMetadata;
  let reached!: () => void;
  const reading = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  provider.getSeriesMetadata = async (...args) => {
    reached();
    await answered;
    return read(...args);
  };
  const running = refresh();
  await reading;
  assert.equal(dismissMatchUpdate(1, true), true);
  answer();
  await running;
  assert.equal(
    listMatchUpdates().length,
    0,
    "The provider state is the one that was dismissed"
  );
});

test("Discord announces each provider state once", async () => {
  setNotificationSettings({
    discord: { enabled: true, webhookUrl: "https://discord.test/webhook" },
  });
  match(1, base());
  latest = { 100: base({ genres: ["Drama", "Romance"] }) };
  await refresh();
  await refresh();
  assert.equal(discordPosts.length, 1);
  assert.match(discordPosts[0], /Sample Series/);
  latest[100] = base({ genres: ["Drama", "Romance", "Mystery"] });
  await refresh();
  assert.equal(discordPosts.length, 2);
});

for (const cancel of [false, true])
  test(`a rate-limited provider update alert ${cancel ? "stops waiting when the Task is cancelled" : "is sent after the wait"} and is never sent later`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    setNotificationSettings({
      discord: { enabled: true, webhookUrl: "https://discord.test/webhook" },
    });
    match(1, base());
    latest = { 100: base({ genres: ["Drama", "Romance"] }) };
    const answer = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const response = await answer(input as string, init);
      return String(input).startsWith("https://discord.test/") &&
        discordPosts.length === 1
        ? new Response(null, {
            status: 429,
            headers: { "retry-after": "400" },
          })
        : response;
    }) as typeof fetch;
    const controller = new AbortController();
    const waiting = Promise.withResolvers<void>();
    const lines: string[] = [];
    const pending = refreshMatchedSeries({
      checkCancelled() {},
      progress() {},
      log: (_level, message) => {
        lines.push(message);
        if (/Discord asked.* 400s/.test(message)) waiting.resolve();
      },
      signal: controller.signal,
    });
    // Also settles, and fails below, when the Task ends without waiting.
    await Promise.race([waiting.promise, pending]);
    assert.ok(lines.some((line) => /Discord asked/.test(line)));
    assert.equal(discordPosts.length, 1);
    if (cancel) {
      controller.abort(new JobCancelled());
      await assert.rejects(pending, JobCancelled);
    } else {
      // The wait starts right after its log line.
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(400_000);
      await pending;
      assert.ok(
        lines.includes("Discord notification sent for 1 provider update")
      );
    }
    const sent = cancel ? 1 : 2;
    assert.equal(discordPosts.length, sent);
    await refresh();
    assert.equal(discordPosts.length, sent);
  });

test("provider read failures are reported without inventing updates", async () => {
  match(1, base());
  await assert.rejects(refresh(), /Providers could not be read/);
  assert.equal(getDb().select().from(schema.matchUpdates).all().length, 0);
});

test("diff ignores values the provider stopped returning and counts only added tags", () => {
  const applied = base({
    tags: ["School", "Drama"],
    volumeCovers: [{ number: 1, url: "v1" }],
  });
  assert.deepEqual(
    diffMatchedMetadata(
      applied,
      base({
        tags: ["School"],
        genres: [],
        summary: undefined,
        volumeCovers: [{ number: 1, url: "v1" }],
      })
    ),
    []
  );
  assert.deepEqual(
    diffMatchedMetadata(
      applied,
      base({
        tags: ["School", "Drama"],
        volumeCovers: [
          { number: 1, url: "v1" },
          { number: 2, url: "v2" },
        ],
      })
    ).map((change) => change.summary),
    ["1 new volume cover"]
  );
  assert.deepEqual(
    diffMatchedMetadata(
      applied,
      base({
        tags: ["School", "Drama"],
        volumeCovers: [
          { number: 1, url: "v1" },
          { number: 2, url: "v2" },
        ],
        coverUrl: "x",
      }),
      ["cover"]
    ),
    [],
    "Cover protection covers volume covers"
  );
  assert.deepEqual(
    diffMatchedMetadata(base(), base({ title: "Brand New Title" })).map(
      (change) => change.field
    ),
    ["title"]
  );
});

test("the upgrade migration adds match updates and better-edition context without touching existing finds", async () => {
  const { default: Database } = await import("better-sqlite3");
  const { migrateSchema } = await import("../src/db/migrations.js");
  const sqlite = new Database(":memory:");
  migrateSchema(sqlite);
  sqlite.exec(
    "DROP TABLE match_updates; ALTER TABLE watched_search_new DROP COLUMN better_edition_json; DELETE FROM schema_migrations WHERE version >= 19"
  );
  sqlite
    .prepare(
      "INSERT INTO watched_search_new (search_id, source, query, gallery_id, title, found_at) VALUES (1, 'hitomi', 'q', '7', 'Kept', '2026-01-01')"
    )
    .run();
  migrateSchema(sqlite);
  migrateSchema(sqlite);
  const columns = (
    sqlite.prepare("PRAGMA table_info(watched_search_new)").all() as {
      name: string;
    }[]
  ).map((column) => column.name);
  assert.ok(columns.includes("better_edition_json"));
  assert.ok(
    sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_match_updates_series'"
      )
      .get()
  );
  assert.deepEqual(
    sqlite
      .prepare("SELECT title, better_edition_json FROM watched_search_new")
      .all(),
    [{ title: "Kept", better_edition_json: null }]
  );
  sqlite.close();
});

/** `GET /home/updates`, conditionally when an ETag is given. */
async function readUpdates(etag?: string) {
  const response = await api.request(
    "/home/updates",
    etag ? { headers: { "If-None-Match": etag } } : {}
  );
  return {
    status: response.status,
    etag: response.headers.get("etag") ?? "",
    cacheControl: response.headers.get("cache-control"),
    body:
      response.status === 200
        ? ((await response.json()) as {
            items: { changes: { field: string }[] }[];
          })
        : null,
  };
}
const changedFields = (reply: Awaited<ReturnType<typeof readUpdates>>) =>
  reply.body?.items.map((item) => item.changes.map((change) => change.field));

test("unchanged provider updates revalidate as 304, and every dismissal, protection or applied change shows on the next read", async () => {
  match(1, base());
  latest = {
    100: base({ summary: "A rewritten summary.", status: "COMPLETED" }),
  };
  await refresh();
  let reply = await readUpdates();
  assert.equal(reply.cacheControl, "no-cache");
  assert.match(reply.etag, /^W\//);
  assert.deepEqual(changedFields(reply), [["summary", "status"]]);
  assert.equal((await readUpdates(reply.etag)).status, 304);
  assert.equal((await readUpdates(reply.etag)).status, 304, "stays unchanged");

  assert.equal(dismissMatchUpdate(1, true), true);
  reply = await readUpdates(reply.etag);
  assert.equal(reply.status, 200);
  assert.deepEqual(changedFields(reply), []);
  assert.equal(dismissMatchUpdate(1, false), true);
  reply = await readUpdates(reply.etag);
  assert.deepEqual(changedFields(reply), [["summary", "status"]]);

  await saveFieldPolicy(1, ["summary"], getFieldPolicy(1).revision);
  reply = await readUpdates(reply.etag);
  assert.equal(reply.status, 200);
  assert.deepEqual(changedFields(reply), [["status"]]);

  // Apply & Sync stores the provider's metadata on the match; no other column changes.
  match(1, latest[100]);
  reply = await readUpdates(reply.etag);
  assert.equal(reply.status, 200);
  assert.deepEqual(changedFields(reply), []);
  assert.equal((await readUpdates(reply.etag)).status, 304);
});

test("a new refresh Task changes the provider updates reply", async () => {
  const etag = (await api.request("/home/updates")).headers.get("etag") ?? "";
  const job = (await (
    await api.request("/home/updates/refresh", { method: "POST" })
  ).json()) as { id: number };
  const response = await api.request("/home/updates", {
    headers: { "If-None-Match": etag },
  });
  assert.equal(response.status, 200);
  assert.equal(
    ((await response.json()) as { refresh: { id: number } }).refresh.id,
    job.id
  );
});

test("a provider title change that keeps the same fingerprint still shows the new title", async () => {
  match(1, base());
  latest = { 100: base({ status: "COMPLETED" }) };
  await refresh();
  assert.equal(listMatchUpdates()[0].candidateTitle, "Sample Series");
  const hash = getDb().select().from(schema.matchUpdates).get()?.latestHash;
  latest = { 100: base({ status: "COMPLETED", title: "SAMPLE SERIES" }) };
  await refresh();
  assert.equal(
    getDb().select().from(schema.matchUpdates).get()?.latestHash,
    hash,
    "the fingerprint ignores letter case"
  );
  assert.equal(listMatchUpdates()[0].candidateTitle, "SAMPLE SERIES");
});

test("scheduled match refresh bypasses MyAnimeList and MangaDex caches to detect upstream changes immediately", async () => {
  const mal = getProvider("myanimelist")!;
  setProviderSetting("myanimelist", {
    enabled: true,
    credentials: { clientId: "refresh-client" },
  });
  let malCalls = 0;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/Library/libraries"))
      return Response.json([{ id: 1, name: "Manga", type: 0 }]);
    if (url.includes("/Series/all-v2"))
      return Response.json([
        { id: 1, libraryId: 1, name: "Cached Series", coverImage: "c1.jpg" },
      ]);
    if (url.startsWith("https://api.myanimelist.net/v2/manga/777")) {
      malCalls++;
      return Response.json({
        id: 777,
        title: "Cached Series",
        status: malCalls === 1 ? "currently_publishing" : "finished",
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  mal.setCredentials({ clientId: "refresh-client" });
  const initial = await mal.getSeriesMetadata("777");
  assert.equal(initial.status, "ONGOING");
  assert.equal(malCalls, 1);

  getDb()
    .insert(schema.seriesMatches)
    .values({
      kavitaSeriesId: 1,
      status: "matched",
      providerId: "myanimelist",
      providerSeriesId: "777",
      confirmed: true,
      matchScore: 1,
      metadataJson: JSON.stringify(initial),
    })
    .run();

  // Normal read hits cache (no second fetch).
  assert.equal((await mal.getSeriesMetadata("777")).status, "ONGOING");
  assert.equal(malCalls, 1);

  // Scheduled refresh bypasses cache and detects the COMPLETED status immediately.
  const outcome = await refresh();
  assert.equal(malCalls, 2);
  assert.equal(outcome.updates, 1);
  assert.deepEqual(
    listMatchUpdates()[0]?.changes.map((c) => c.summary),
    ["Status: Ongoing → Completed"]
  );
});

/** Kavita lists these series ids in one library. */
function kavitaLists(ids: number[]) {
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/Library/libraries"))
      return Response.json([{ id: 1, name: "Manga", type: 0 }]);
    if (url.includes("/Series/all-v2"))
      return Response.json(
        ids.map((id) => ({
          id,
          libraryId: 1,
          name: `Series ${String(id).padStart(3, "0")}`,
          coverImage: `c${id}.jpg`,
        }))
      );
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
}
const matchOn = (
  seriesId: number,
  providerId: string,
  providerSeriesId: string
) =>
  getDb()
    .insert(schema.seriesMatches)
    .values({
      kavitaSeriesId: seriesId,
      status: "matched",
      providerId,
      providerSeriesId,
      confirmed: true,
      matchScore: 1,
      metadataJson: JSON.stringify(
        base({ providerId, providerSeriesId, title: `Series ${seriesId}` })
      ),
    })
    .run();

/** Replace each provider's single-item read; restored after the test. */
function stubReads(
  t: { after: (fn: () => void) => void },
  read: (providerId: string, id: string) => Promise<SeriesMetadata>
) {
  for (const id of ["anilist", "mangadex", "myanimelist"]) {
    const instance = getProvider(id)!;
    const { getSeriesMetadata, getSeriesMetadataBatch } = instance;
    instance.getSeriesMetadataBatch = undefined;
    instance.getSeriesMetadata = (seriesId) => read(id, seriesId);
    t.after(() => {
      Object.assign(instance, { getSeriesMetadata, getSeriesMetadataBatch });
    });
    setProviderSetting(id, { enabled: true });
  }
}

test("the three Metadata Providers refresh at the same time", async (t) => {
  kavitaLists([1, 2, 3]);
  matchOn(1, "anilist", "10");
  matchOn(2, "mangadex", "20");
  matchOn(3, "myanimelist", "30");
  const started: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  stubReads(t, async (providerId, id) => {
    started.push(providerId);
    if (started.length === 3) release();
    await gate;
    return base({ providerId, providerSeriesId: id, status: "COMPLETED" });
  });
  const outcome = await Promise.race([
    refresh(),
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error(`Only ${started.join(", ")} started`)),
        2000
      )
    ),
  ]);
  assert.deepEqual(started.toSorted(), ["anilist", "mangadex", "myanimelist"]);
  assert.equal(outcome.updates, 3);
});

test("MyAnimeList entries are read three at a time", async (t) => {
  const ids = [1, 2, 3, 4, 5, 6, 7];
  kavitaLists(ids);
  for (const id of ids) matchOn(id, "myanimelist", String(700 + id));
  let inFlight = 0,
    most = 0;
  stubReads(t, async (providerId, id) => {
    most = Math.max(most, ++inFlight);
    await new Promise((resolve) => setTimeout(resolve, 20));
    inFlight--;
    return base({
      providerId,
      providerSeriesId: id,
      title: `Series ${Number(id) - 700}`,
    });
  });
  const outcome = await refresh();
  assert.equal(most, 3);
  assert.equal(outcome.processed, 7);
  assert.equal(outcome.unchanged, 7);
});

test("progress and log lines are written once per 50-series chunk, in series order", async (t) => {
  const ids = Array.from({ length: 61 }, (_, index) => index + 1);
  kavitaLists(ids);
  for (const id of ids.slice(0, 60)) matchOn(id, "anilist", String(id));
  matchOn(61, "mangadex", "61");
  stubReads(t, async (providerId, id) =>
    Number(id) === 7
      ? Promise.reject(new Error("gone"))
      : base({
          providerId,
          providerSeriesId: id,
          title: `Series ${id}`,
          status: "COMPLETED",
        })
  );
  setProviderSetting("mangadex", { enabled: false });
  const progress: [number, number][] = [];
  const batches: { level: string; message: string }[][] = [];
  const lines: string[] = [];
  const outcome = await refreshMatchedSeries({
    checkCancelled() {},
    progress: (current, total) => progress.push([current, total]),
    log: (_, message) => lines.push(message),
    logBatch: (entries) => batches.push([...entries]),
  });
  assert.deepEqual(outcome, {
    processed: 61,
    updates: 59,
    unchanged: 0,
    failed: 1,
    skipped: 1,
  });
  assert.deepEqual(progress, [
    [0, 61],
    [1, 61],
    [51, 61],
    [61, 61],
  ]);
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [50, 10]
  );
  assert.deepEqual(batches[0][0], {
    level: "warn",
    message: "Series 007: could not read AniList entry 7: gone",
  });
  assert.deepEqual(
    batches[0].slice(1, 3).map((entry) => entry.message),
    [
      "Series 001: Status: Ongoing → Completed",
      "Series 002: Status: Ongoing → Completed",
    ]
  );
  assert.equal(
    batches[1].at(-1)!.message,
    "Series 060: Status: Ongoing → Completed"
  );
  assert.deepEqual(lines, [
    "Checked 61 matched series; 59 have provider updates; 1 could not be read; 1 skipped (provider disabled).",
  ]);
});

test("a MangaDex cover list that cannot be read is not reported as a new cover", async () => {
  const mangadex = getProvider("mangadex")!;
  setProviderSetting("mangadex", { enabled: true });
  const manga = {
    id: "manga-1",
    attributes: {
      title: { en: "Series One" },
      status: "ongoing",
      originalLanguage: "ja",
    },
    relationships: [
      {
        id: "cover-uuid-1",
        type: "cover_art",
        attributes: { fileName: "main.jpg" },
      },
    ],
  };
  let coverListReadable = true;
  let volumeFile = "vol1.jpg";
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/Library/libraries"))
      return Response.json([{ id: 1, name: "Manga", type: 0 }]);
    if (url.includes("/Series/all-v2"))
      return Response.json([
        { id: 1, libraryId: 1, name: "Series One", coverImage: "c1.jpg" },
      ]);
    if (url.startsWith("https://api.mangadex.org/manga/manga-1?"))
      return Response.json({ result: "ok", response: "entity", data: manga });
    if (url.startsWith("https://api.mangadex.org/manga?"))
      return Response.json({
        result: "ok",
        response: "collection",
        data: [manga],
      });
    if (url.startsWith("https://api.mangadex.org/cover?"))
      return coverListReadable
        ? Response.json({
            result: "ok",
            response: "collection",
            data: [
              {
                id: "c1",
                attributes: {
                  volume: "1",
                  fileName: volumeFile,
                  locale: "ja",
                  updatedAt: "2024-01-01T00:00:00+00:00",
                },
              },
            ],
          })
        : new Response("boom", { status: 500 });
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const applied = await mangadex.getSeriesMetadata("manga-1", undefined, {
    bypassCache: true,
  });
  assert.equal(
    applied.coverUrl,
    "https://uploads.mangadex.org/covers/manga-1/vol1.jpg"
  );
  getDb()
    .insert(schema.seriesMatches)
    .values({
      kavitaSeriesId: 1,
      status: "matched",
      providerId: "mangadex",
      providerSeriesId: "manga-1",
      confirmed: true,
      matchScore: 1,
      metadataJson: JSON.stringify(applied),
    })
    .run();

  // Nothing changed upstream; only the list of volume covers is unreadable,
  // which leaves the reading with the entry's main cover in place of Volume 1.
  coverListReadable = false;
  const lines: string[] = [];
  const outcome = await refreshMatchedSeries({
    checkCancelled() {},
    progress() {},
    log: (level, message) => lines.push(`${level}: ${message}`),
  });
  assert.deepEqual(lines.slice(0, -1), [
    "warn: Series One: could not read the volume covers of MangaDex entry manga-1; this check kept the covers seen last",
  ]);
  assert.equal(outcome.failed, 0);
  assert.deepEqual(
    listMatchUpdates().map((update) => update.changes),
    []
  );
  assert.equal(outcome.updates, 0);
  assert.equal(outcome.unchanged, 1);

  // A real change is still reported next to the unreadable list, without a cover.
  setNotificationSettings({
    discord: { enabled: true, webhookUrl: "https://discord.test/webhook" },
  });
  const posts: string[] = [];
  const mangadexFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    if (!String(input).startsWith("https://discord.test/"))
      return mangadexFetch(input as string, init);
    posts.push(String(init?.body));
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  manga.attributes.status = "completed";
  await refresh();
  assert.deepEqual(
    listMatchUpdates().map((update) =>
      update.changes.map((change) => change.summary)
    ),
    [["Status: Ongoing → Completed"]]
  );
  assert.equal(posts.length, 1);

  // The provider state is the same whether or not the list could be read, so
  // the update stays dismissed and is not announced a second time.
  assert.equal(dismissMatchUpdate(1, true), true);
  for (const readable of [true, false, true]) {
    coverListReadable = readable;
    await refresh();
    assert.equal(
      listMatchUpdates().length,
      0,
      `Dismissed with the list ${readable ? "readable" : "unreadable"}`
    );
  }
  assert.equal(posts.length, 1);

  // The most recent update can have a newer cover than the applied match.
  volumeFile = "replacement.jpg";
  await refresh();
  assert.equal(
    listMatchUpdates()[0].candidateCoverUrl,
    "https://uploads.mangadex.org/covers/manga-1/replacement.jpg"
  );
  assert.equal(dismissMatchUpdate(1, true), true);
  coverListReadable = false;
  await refresh();
  assert.deepEqual(listMatchUpdates(), []);
  assert.equal(posts.length, 2);
});

test("an explicit description clear differs from a missing description", () => {
  const cleared = base({ summary: "" });
  const missing = base({ summary: undefined });
  for (const applied of [base(), missing])
    assert.deepEqual(diffMatchedMetadata(applied, cleared), [
      { field: "summary", summary: "Clear description" },
    ]);
  assert.deepEqual(diffMatchedMetadata(cleared, cleared), []);
  assert.deepEqual(diffMatchedMetadata(base(), cleared, ["summary"]), []);
  assert.notEqual(
    matchedMetadataProjection(cleared),
    matchedMetadataProjection(missing)
  );
});

test("an unfamiliar default title cannot replace a picked title or the live Kavita title", async () => {
  match(1, base({ appliedTitleFrom: "picked" }));
  match(2, base({ providerSeriesId: "200", appliedTitleFrom: "english" }));
  latest[100] = base({ title: "Another Title" });
  latest[200] = base({ providerSeriesId: "200", title: "Quiet Series" });
  await refresh();
  assert.deepEqual(
    listMatchUpdates().map((update) => update.seriesId),
    []
  );
});

test("a provider or entry mismatch is a failed read and leaves the previous update intact", async () => {
  match(1, base());
  match(2, base({ providerSeriesId: "200" }));
  latest[100] = base({ status: "HIATUS" });
  latest[200] = base({ providerSeriesId: "200" });
  await refresh();
  latest[100] = base({ providerSeriesId: "999", status: "COMPLETED" });
  latest[200] = base({
    providerSeriesId: "200",
    providerId: "mangadex",
    status: "COMPLETED",
  });
  await assert.rejects(refresh(), /Providers could not be read/);
  assert.deepEqual(
    listMatchUpdates().map((update) => update.changes[0].summary),
    ["Status: Ongoing → Hiatus"]
  );
});

test("MyAnimeList rejects another manga's ID before caching the response", async () => {
  const mal = getProvider("myanimelist")!;
  mal.setCredentials({ clientId: "mismatch" });
  globalThis.fetch = async () => Response.json({ id: 222, title: "Unrelated" });
  await assert.rejects(mal.getSeriesMetadata("111"), /MyAnimeList/);
  globalThis.fetch = async () => Response.json({ id: 111, title: "Correct" });
  assert.equal((await mal.getSeriesMetadata("111")).title, "Correct");
});

test("new and replaced volume covers are both reported", () => {
  const applied = base({ volumeCovers: [{ number: 1, url: "old" }] });
  const next = base({
    volumeCovers: [
      { number: 1, url: "replacement" },
      { number: 2, url: "new" },
    ],
  });
  assert.deepEqual(diffMatchedMetadata(applied, next), [
    {
      field: "volumeCovers",
      summary: "1 new volume cover · 1 updated volume cover",
    },
  ]);
});

test("protecting and then unprotecting the last difference preserves its dismissal", async () => {
  match(1, base());
  latest[100] = base({ status: "HIATUS" });
  await refresh();
  assert.ok(dismissMatchUpdate(1, true));
  await saveFieldPolicy(1, ["status"], getFieldPolicy(1).revision);
  assert.deepEqual(listMatchUpdates(), []);
  await refresh();
  await saveFieldPolicy(1, [], getFieldPolicy(1).revision);
  await refresh();
  assert.deepEqual(listMatchUpdates(), []);
  latest[100] = base({ status: "COMPLETED" });
  await refresh();
  assert.equal(listMatchUpdates().length, 1);
});

for (const language of ["keep", "romaji"] as const)
  test(`switching to ${language} without a new title proposal preserves a status dismissal`, async (t) => {
    t.after(() => setTitleLanguage("english"));
    match(1, base({ appliedTitleFrom: "picked" }));
    latest[100] = base({
      status: "HIATUS",
      titlesByLanguage: { english: "Sample Series", romaji: "Sanpuru" },
    });
    await refresh();
    assert.ok(dismissMatchUpdate(1, true));
    setTitleLanguage(language);
    await refresh();
    assert.deepEqual(listMatchUpdates(), []);
  });

test("a 60-day schedule remembers the last check after the Task history expires", async () => {
  const { jobQueue } = await import("../src/jobs/queue.js");
  const createdAt = new Date(Date.now() - 32 * 86_400_000)
    .toISOString()
    .slice(0, 19)
    .replace("T", " ");
  getDb()
    .insert(schema.jobs)
    .values({
      type: "refresh-matched",
      status: "completed",
      createdAt,
      finishedAt: createdAt,
    })
    .run();
  assert.equal(jobQueue.latestCreatedAt("refresh-matched"), createdAt);
  pruneDatabase();
  assert.equal(jobQueue.latest("refresh-matched"), null);
  assert.equal(jobQueue.latestCreatedAt("refresh-matched"), createdAt);
  setKavitaConnection({ baseUrl: "https://other-kavita.test", apiKey: "test" });
  assert.equal(jobQueue.latestCreatedAt("refresh-matched"), null);
  setKavitaConnection({ baseUrl: "https://kavita.test", apiKey: "test" });
  assert.equal(jobQueue.latestCreatedAt("refresh-matched"), createdAt);
});

test("the first refresh after upgrading keeps earlier dismissals and notifications", async () => {
  const { createHash } = await import("node:crypto");
  match(1, base());
  latest[100] = base({ status: "HIATUS" });
  await refresh();
  // Earlier versions included every title option, even for status-only changes.
  const hash = createHash("sha256")
    .update(matchedMetadataProjection(latest[100]))
    .digest("hex");
  getDb()
    .update(schema.matchUpdates)
    .set({ latestHash: hash, dismissedHash: hash, notifiedHash: hash })
    .run();
  await refresh();
  assert.deepEqual(listMatchUpdates(), []);
  const row = getDb().select().from(schema.matchUpdates).get()!;
  assert.equal(row.latestHash, row.notifiedHash);
  latest[100] = base({ status: "COMPLETED" });
  await refresh();
  assert.equal(listMatchUpdates().length, 1);
});

test("clearing a failed check from history also keeps its schedule", async () => {
  const { jobQueue } = await import("../src/jobs/queue.js");
  const check = getDb()
    .insert(schema.jobs)
    .values({ type: "refresh-matched", status: "failed" })
    .returning()
    .get();
  assert.equal(await jobQueue.clearFailed(check.id), 1);
  assert.equal(jobQueue.latestCreatedAt("refresh-matched"), check.createdAt);
});
