import type { JobPayload } from "../src/contracts/jobs.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { desc, eq } from "drizzle-orm";
import type { Job } from "../src/jobs/queue.js";
import { readJson } from "./helpers/json.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-apply-title-"));
const seriesDir = path.join(dataDir, "Live!");
fs.mkdirSync(seriesDir);
process.env.HTOSHO_DATA_DIR = dataDir;

// The DB module reads HTOSHO_DATA_DIR at module initialization, so these test imports must follow the environment setup.
const { initDb, getDb, schema } = await import("../src/db/index.js");
const { buildZip } = await import("../src/downloader/zip.js");
const { parseComicInfo } = await import("../src/downloader/comicinfo.js");
const { readComicInfo } = await import("../src/lib/cbz.js");
const {
  setKavitaConnection,
  setDownloaderSettings,
  DEFAULT_DOWNLOADER,
  setNotificationSettings,
  DEFAULT_NOTIFICATIONS,
} = await import("../src/services/settings.js");
const { runJob } = await import("../src/jobs/executor.js");
const { jobQueue } = await import("../src/jobs/queue.js");
const { api } = await import("../src/routes/api.js");
const { mangaDexProvider } = await import("../src/providers/mangadex.js");

initDb();
// A known installation ID: without one, every Task asks Kavita for it and waits
// through the retries, because this mock does not answer that request.
setKavitaConnection({
  baseUrl: "https://kavita.example",
  apiKey: "secret",
  installId: "test-install",
});
setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: dataDir });
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  mangaDexProvider.clearCache();
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: dataDir });
  setNotificationSettings(DEFAULT_NOTIFICATIONS);
  // A plain-title choice applied by one test must not leak into the next.
  getDb().delete(schema.seriesPlainTitleChoices).run();
});

interface RequestLog {
  url: string;
  init?: RequestInit;
}

const EMPTY_METADATA = {
  id: 1,
  seriesId: 42,
  summary: "",
  genres: [],
  tags: [],
  writers: [],
  coverArtists: [],
  publishers: [],
  characters: [],
  pencillers: [],
  inkers: [],
  imprints: [],
  colorists: [],
  letterers: [],
  editors: [],
  translators: [],
  teams: [],
  locations: [],
  ageRating: 0,
  releaseYear: 0,
  language: "",
  maxCount: 0,
  totalCount: 0,
  publicationStatus: 0,
  webLinks: "",
};

/**
 * Kavita-side mock for the apply flow. The record (id 42) starts under
 * `oldName`; a POST /Series/update carrying a name renames it in place — what
 * real Kavita 0.9.x does. No scans, no sibling entries.
 */
function kavitaApplyMock(
  state: { requests: RequestLog[]; currentName?: string },
  dir: string,
  oldName: string,
  /** The series' current Kavita tags (from the Doujin Provider). */
  kavitaTags: string[] = []
) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    state.requests.push({ url, init });
    if (url.endsWith("/api/Series/update")) {
      const body = JSON.parse(String(init?.body));
      if (typeof body.name === "string" && body.name.trim())
        state.currentName = body.name;
      return Response.json({ ok: true });
    }
    if (url.endsWith("/api/Series/42")) {
      const currentName = state.currentName ?? oldName;
      return Response.json({
        id: 42,
        libraryId: 7,
        name: currentName,
        sortName: currentName,
        folderPath: dir,
      });
    }
    if (url.includes("/api/Library/libraries"))
      return Response.json([
        { id: 7, name: "Test", type: 0, folders: [dataDir] },
      ]);
    if (url.includes("/api/Search/chapters-by-series"))
      return Response.json(
        // A folder only Kavita sees holds the two chapters these tests write.
        (fs.existsSync(dir)
          ? fs.readdirSync(dir)
          : ["Chapter 1.cbz", "Chapter 2.cbz"]
        ).map((name, index) => ({
          id: index + 1,
          files: [{ filePath: path.join(dir, name) }],
        }))
      );
    if (url.includes("/api/Series/metadata?"))
      return Response.json({
        ...EMPTY_METADATA,
        tags: kavitaTags.map((title, id) => ({ id: id + 1, title })),
      });
    if (init?.method === "POST") return Response.json({ ok: true });
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
}

/** apply-series jobs run through the same executor path as every other background job. */
const makeJob = (id: number, payload: JobPayload): Job => ({
  id,
  type: "apply-series",
  payload,
  status: "running",
  progressCurrent: 0,
  progressTotal: 1,
  result: null,
  errorMessage: null,
  createdAt: new Date().toISOString(),
  startedAt: null,
  finishedAt: null,
  dismissedAt: null,
});

test("selected MangaDex title rewrites every chapter and renames the record via API", async () => {
  const files = ["Chapter 1.cbz", "Chapter 2.cbz"].map((name, index) => {
    const file = path.join(seriesDir, name);
    const rating = index === 0 ? "<AgeRating>Adults Only 18+</AgeRating>" : "";
    fs.writeFileSync(
      file,
      buildZip([
        { name: "page.jpg", data: Buffer.from(`image-${index}`) },
        {
          name: "ComicInfo.xml",
          data: Buffer.from(
            `<ComicInfo><Title>Chapter ${index + 1}</Title><Series>Old Name</Series>${rating}</ComicInfo>`
          ),
        },
      ])
    );
    return file;
  });
  setNotificationSettings({
    discord: { enabled: true, webhookUrl: "https://discord.test/webhook" },
  });
  let notifications = 0;
  const state = { requests: [] as RequestLog[] };
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = String(input);
    if (url === "https://discord.test/webhook") {
      notifications += 1;
      return new Response(null, { status: 204 });
    }
    if (
      url.includes(
        "api.mangadex.org/manga/00faf1ea-5086-4d75-9621-5a597e523e21?"
      )
    ) {
      return Response.json({
        data: {
          id: "00faf1ea-5086-4d75-9621-5a597e523e21",
          attributes: {
            title: { "ja-ro": "Live!: Soto de Koubi Shiyou!" },
            altTitles: [{ en: "Let's Do It Outside!" }],
            status: "completed",
            originalLanguage: "ja",
          },
          relationships: [],
        },
      });
    }
    if (url.includes("api.mangadex.org/cover?"))
      return Response.json({ response: "collection", data: [] });
    return kavitaApplyMock(state, seriesDir, "Old Name")(input, init);
  }) as typeof fetch;

  const historyBefore = getDb().select().from(schema.syncHistory).all().length;
  const summary = await runJob(
    makeJob(900, {
      seriesId: 42,
      providerId: "mangadex",
      providerSeriesId: "00faf1ea-5086-4d75-9621-5a597e523e21",
      selectedTitle: "Live!: Soto de Koubi Shiyou!",
      excludedFields: [
        "summary",
        "genres",
        "tags",
        "writers",
        "artists",
        "releaseDate",
        "language",
        "status",
        "url",
      ],
      cover: false,
      score: 0.39,
    }),
    () => {}
  );

  assert.equal(summary.processed, 1);
  assert.equal(summary.matched, 1);
  assert.equal(summary.failed, 0);
  assert.equal(
    notifications,
    0,
    "successful manual matches do not send Discord notifications"
  );
  assert.equal(summary.titleFilesUpdated, 2);
  assert.equal(summary.titleFilesVerified, 2);
  assert.ok(summary.pushed?.includes("name"));
  assert.equal(summary.coverUpdated, false);
  assert.equal(summary.volumeCoversUpdated, 0);
  // Every chapter carries the new Series value and keeps its own rating.
  for (const [index, file] of files.entries()) {
    const { fields } = parseComicInfo((await readComicInfo(file))!);
    assert.equal(fields.Series, "Live!: Soto de Koubi Shiyou!");
    assert.equal(fields.AgeRating, index === 0 ? "Adults Only 18+" : undefined);
  }
  // The record is renamed in place via /Series/update — no scan, no new entry.
  const updates = state.requests.filter((request) =>
    request.url.endsWith("/api/Series/update")
  );
  assert.equal(updates.length, 1);
  assert.equal(
    JSON.parse(String(updates[0].init?.body)).name,
    "Live!: Soto de Koubi Shiyou!"
  );
  assert.equal(
    state.requests.filter((request) =>
      request.url.includes("/api/Library/scan")
    ).length,
    0
  );
  // The match row stays on the same record id.
  const db = getDb();
  const row = db
    .select()
    .from(schema.seriesMatches)
    .where(eq(schema.seriesMatches.kavitaSeriesId, 42))
    .get();
  assert.ok(row);
  assert.equal(row.status, "matched");
  assert.equal(
    row.confirmed,
    true,
    "applying a candidate records the user approval"
  );
  assert.equal(
    row.matchScore,
    0.39,
    "approval must not inflate the automatic confidence"
  );
  assert.equal(
    (await readJson(await api.request("/series/low-confidence"))).count,
    0
  );
  assert.deepEqual(
    await readJson(await api.request("/series/needs-review")),
    []
  );
  assert.equal(
    getDb().select().from(schema.syncHistory).all().length,
    historyBefore + 1,
    "one apply creates one history entry"
  );
  const operation = db
    .select()
    .from(schema.metadataOperations)
    .where(eq(schema.metadataOperations.jobId, 900))
    .get()!;
  assert.equal(JSON.parse(operation.beforeJson).fields.title.value, "Old Name");
  assert.equal(
    JSON.parse(operation.afterJson!).fields.title.value,
    "Live!: Soto de Koubi Shiyou!"
  );
  const snapshots = db
    .select()
    .from(schema.metadataOperationSteps)
    .where(eq(schema.metadataOperationSteps.operationId, operation.id))
    .all();
  assert.equal(snapshots.length, 2);
  for (const step of snapshots) {
    assert.equal(
      parseComicInfo(JSON.parse(step.beforeJson).xml).fields.Series,
      "Old Name"
    );
    assert.equal(
      parseComicInfo(JSON.parse(step.afterJson!).xml).fields.Series,
      "Live!: Soto de Koubi Shiyou!"
    );
  }
});

test("punctuation-only title change rewrites ComicInfo.Series and renames via API without a scan", async () => {
  const anilistDir = path.join(dataDir, "Bitch na Inane-sama");
  fs.mkdirSync(anilistDir);
  const files = ["Vol 1.cbz", "Vol 2.cbz"].map((name, index) => {
    const file = path.join(anilistDir, name);
    fs.writeFileSync(
      file,
      buildZip([
        { name: "page.jpg", data: Buffer.from(`image-${index}`) },
        {
          name: "ComicInfo.xml",
          data: Buffer.from(
            `<ComicInfo><Title>Vol ${index + 1}</Title><Series>Bitch na Inane-sama</Series></ComicInfo>`
          ),
        },
      ])
    );
    return file;
  });
  const state = { requests: [] as RequestLog[] };
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = String(input);
    if (url.includes("graphql.anilist.co")) {
      return Response.json({
        data: {
          Media: {
            id: 129747,
            title: { romaji: "Bitch na In`ane-sama" },
            format: "ONE_SHOT",
            coverImage: {},
            description: "",
            averageScore: 0,
            startDate: null,
            genres: [],
            tags: [],
            studios: null,
            status: "FINISHED",
          },
        },
      });
    }
    return kavitaApplyMock(
      state,
      anilistDir,
      "Bitch na Inane-sama"
    )(input, init);
  }) as typeof fetch;

  const summary = await runJob(
    makeJob(901, {
      seriesId: 42,
      providerId: "anilist",
      providerSeriesId: "129747",
      excludedFields: [
        "summary",
        "genres",
        "tags",
        "writers",
        "artists",
        "releaseDate",
        "language",
        "status",
        "url",
      ],
      cover: false,
    }),
    () => {}
  );

  assert.equal(summary.processed, 1);
  assert.equal(summary.matched, 1);
  assert.equal(summary.failed, 0);
  assert.equal(summary.titleFilesUpdated, 2);
  assert.equal(summary.titleFilesVerified, 2);
  for (const file of files)
    assert.equal(
      parseComicInfo((await readComicInfo(file))!).fields.Series,
      "Bitch na In`ane-sama"
    );
  // The punctuation-only difference still goes through /Series/update so
  // Kavita's display name follows the files — and no scan is fired.
  const updates = state.requests.filter((request) =>
    request.url.endsWith("/api/Series/update")
  );
  assert.equal(updates.length, 1);
  assert.equal(
    JSON.parse(String(updates[0].init?.body)).name,
    "Bitch na In`ane-sama"
  );
  assert.equal(
    state.requests.filter((request) =>
      request.url.includes("/api/Library/scan")
    ).length,
    0
  );
});

test("remaining metadata is pushed to the same record, and the match row stays put", async () => {
  const fullDir = path.join(dataDir, "Full Sync");
  fs.mkdirSync(fullDir);
  for (const name of ["Chapter 1.cbz", "Chapter 2.cbz"]) {
    fs.writeFileSync(
      path.join(fullDir, name),
      buildZip([
        { name: "page.jpg", data: Buffer.from("image") },
        {
          name: "ComicInfo.xml",
          data: Buffer.from("<ComicInfo><Series>Old Name</Series></ComicInfo>"),
        },
      ])
    );
  }
  const state = { requests: [] as RequestLog[] };
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = String(input);
    if (
      url.includes(
        "api.mangadex.org/manga/00faf1ea-5086-4d75-9621-5a597e523e21?"
      )
    ) {
      return Response.json({
        data: {
          id: "00faf1ea-5086-4d75-9621-5a597e523e21",
          attributes: {
            title: { "ja-ro": "Live!: Soto de Koubi Shiyou!" },
            altTitles: [{ en: "Let's Do It Outside!" }],
            status: "completed",
            originalLanguage: "ja",
          },
          relationships: [],
        },
      });
    }
    if (url.includes("api.mangadex.org/cover?"))
      return Response.json({ response: "collection", data: [] });
    return kavitaApplyMock(state, fullDir, "Old Name")(input, init);
  }) as typeof fetch;

  const summary = await runJob(
    makeJob(902, {
      seriesId: 42,
      providerId: "mangadex",
      providerSeriesId: "00faf1ea-5086-4d75-9621-5a597e523e21",
      selectedTitle: "Live!: Soto de Koubi Shiyou!",
      cover: false,
    }),
    () => {}
  );

  assert.equal(summary.processed, 1);
  assert.equal(summary.matched, 1);
  assert.equal(summary.failed, 0);
  assert.equal(summary.titleFilesUpdated, 2);
  assert.equal(summary.titleFilesVerified, 2);
  // The rename and the remaining metadata land on the same record — write + re-lock.
  const updates = state.requests.filter((request) =>
    request.url.endsWith("/api/Series/update")
  );
  assert.equal(updates.length, 1);
  assert.equal(
    JSON.parse(String(updates[0].init?.body)).name,
    "Live!: Soto de Koubi Shiyou!"
  );
  const metadataWrites = state.requests.filter(
    (request) =>
      request.url.endsWith("/api/Series/metadata") &&
      request.init?.method === "POST"
  );
  assert.equal(metadataWrites.length, 2);
  for (const request of metadataWrites) {
    const body = JSON.parse(String(request.init?.body));
    assert.equal(body.seriesMetadata.seriesId, 42);
  }
  // The match row stays on the same record id.
  const db = getDb();
  const row = db
    .select()
    .from(schema.seriesMatches)
    .where(eq(schema.seriesMatches.kavitaSeriesId, 42))
    .get();
  assert.ok(row);
  assert.equal(row.status, "matched");
  assert.equal(row.providerId, "mangadex");
});

test("alternate English title (not display or romanized) is accepted as selectedTitle", async () => {
  const altDir = path.join(dataDir, "Demon-Hentai");
  fs.mkdirSync(altDir);
  const files = ["Chapter 1.cbz", "Chapter 2.cbz"].map((name, index) => {
    const file = path.join(altDir, name);
    fs.writeFileSync(
      file,
      buildZip([
        { name: "page.jpg", data: Buffer.from(`image-${index}`) },
        {
          name: "ComicInfo.xml",
          data: Buffer.from(
            `<ComicInfo><Title>Chapter ${index + 1}</Title><Series>Old Name</Series></ComicInfo>`
          ),
        },
      ])
    );
    return file;
  });
  const state = { requests: [] as RequestLog[] };
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = String(input);
    if (
      url.includes(
        "api.mangadex.org/manga/001f1dae-a245-4125-9ee3-f8e80c634990?"
      )
    ) {
      // Display title is the romanized one; the name the folder actually
      // matches lives in altTitles — the matcher offers it as selectedTitle.
      return Response.json({
        data: {
          id: "001f1dae-a245-4125-9ee3-f8e80c634990",
          attributes: {
            title: { en: "DH! ~Himorogi Hyaku Yome Gatari~" },
            altTitles: [{ en: "Demon-Hentai - Shrine of One Hundred Wives" }],
            status: "completed",
            originalLanguage: "ja",
          },
          relationships: [],
        },
      });
    }
    if (url.includes("api.mangadex.org/cover?"))
      return Response.json({ response: "collection", data: [] });
    return kavitaApplyMock(state, altDir, "Old Name")(input, init);
  }) as typeof fetch;

  const summary = await runJob(
    makeJob(903, {
      seriesId: 42,
      providerId: "mangadex",
      providerSeriesId: "001f1dae-a245-4125-9ee3-f8e80c634990",
      selectedTitle: "Demon-Hentai - Shrine of One Hundred Wives",
      excludedFields: [
        "summary",
        "genres",
        "tags",
        "writers",
        "artists",
        "releaseDate",
        "language",
        "status",
        "url",
      ],
      cover: false,
    }),
    () => {}
  );

  assert.equal(summary.processed, 1);
  assert.equal(summary.matched, 1);
  assert.equal(summary.failed, 0);
  assert.equal(summary.titleFilesUpdated, 2);
  assert.equal(summary.titleFilesVerified, 2);
  for (const file of files)
    assert.equal(
      parseComicInfo((await readComicInfo(file))!).fields.Series,
      "Demon-Hentai - Shrine of One Hundred Wives"
    );
});

test("manual Apply & Sync skips both title writes when only a guessed folder exists", async () => {
  const folder = "Title preflight";
  const files = labelledSeriesFiles(folder);
  const logs: Array<{ level: string; message: string }> = [];
  const notifications: Array<{
    embeds: Array<{
      title: string;
      fields: Array<{ name: string; value: string }>;
    }>;
  }> = [];
  setNotificationSettings({
    discord: { enabled: true, webhookUrl: "https://discord.test/webhook" },
  });
  const state = { requests: [] as RequestLog[], currentName: DOWNLOADED_NAME };
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = String(input);
    if (url === "https://discord.test/webhook") {
      notifications.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    }
    if (
      url.includes(
        "api.mangadex.org/manga/00faf1ea-5086-4d75-9621-5a597e523e21?"
      )
    ) {
      return Response.json({
        data: {
          id: "00faf1ea-5086-4d75-9621-5a597e523e21",
          attributes: {
            title: { "ja-ro": "Live!: Soto de Koubi Shiyou!" },
            description: { en: "Selected summary" },
            status: "completed",
            originalLanguage: "ja",
          },
          relationships: [],
        },
      });
    }
    if (url.includes("api.mangadex.org/cover?"))
      return Response.json({ response: "collection", data: [] });
    return kavitaApplyMock(
      state,
      path.join(dataDir, "not-mounted", folder),
      DOWNLOADED_NAME
    )(input, init);
  }) as typeof fetch;

  const result = await runJob(
    makeJob(905, {
      seriesId: 42,
      providerId: "mangadex",
      providerSeriesId: "00faf1ea-5086-4d75-9621-5a597e523e21",
      cover: false,
    }),
    (level, message) => logs.push({ level, message })
  );

  assert.equal(result.processed, 1);
  assert.equal(result.matched, 1);
  assert.equal(result.failed, 0);
  assert.equal(result.warnings, 1);
  assert.equal(result.titleFilesUpdated, undefined);
  assert.equal(result.pushed?.includes("name"), false);
  assert.equal(state.currentName, DOWNLOADED_NAME);
  assert.ok(result.pushed?.includes("summary"));
  for (const file of files)
    assert.equal(
      parseComicInfo((await readComicInfo(file))!).fields.Series,
      DOWNLOADED_NAME
    );
  assert.ok(
    logs.some(
      (entry) =>
        entry.level === "warn" &&
        entry.message.includes("Title was not changed")
    )
  );
  const [history] = getDb()
    .select()
    .from(schema.syncHistory)
    .where(eq(schema.syncHistory.kavitaSeriesId, 42))
    .orderBy(desc(schema.syncHistory.id))
    .all();
  assert.match(
    JSON.parse(history.detailsJson!).warnings[0],
    /Library Path Mapping in Settings → Kavita → Kavita library folders/
  );
  assert.deepEqual(
    notifications,
    [],
    "manual matching stays silent even when it completes with warnings"
  );
  assert.ok(
    state.requests.some(
      (request) =>
        request.url.endsWith("/api/Series/metadata") &&
        JSON.parse(String(request.init?.body)).seriesMetadata.summary ===
          "Selected summary"
    )
  );
  const row = getDb()
    .select()
    .from(schema.seriesMatches)
    .where(eq(schema.seriesMatches.kavitaSeriesId, 42))
    .get();
  assert.equal(row?.status, "matched");
});

for (const failure of ["open", "rename"]) {
  test(
    failure === "open"
      ? "manual Apply & Sync applies other metadata when a mapped CBZ cannot be read"
      : "manual Apply & Sync rolls back and reports a denied archive rewrite",
    async (t) => {
      const folder = "Mapped archive " + failure;
      const kavitaRoot = path.join(dataDir, "Remote title library");
      const localRoot = path.join(dataDir, "Mounted title library");
      const files = labelledSeriesFiles(
        path.join("Mounted title library", folder)
      );
      const dir = path.join(localRoot, folder);
      setDownloaderSettings({
        ...DEFAULT_DOWNLOADER,
        libraryPathMappings: [{ kavitaPath: kavitaRoot, localPath: localRoot }],
      });
      const state = {
        requests: [] as RequestLog[],
        currentName: DOWNLOADED_NAME,
      };
      const serveKavita = kavitaApplyMock(
        state,
        path.join(kavitaRoot, folder),
        DOWNLOADED_NAME
      );
      const mangaId = "00faf1ea-5086-4d75-9621-5a597e523e21";
      let summary = "Old summary";
      globalThis.fetch = async (input, init) => {
        const url = String(input);
        if (url.includes("api.mangadex.org/manga/" + mangaId + "?"))
          return Response.json({
            data: {
              id: mangaId,
              attributes: {
                title: { en: "Lantern Keeper" },
                description: { en: "Selected summary" },
              },
              relationships: [],
            },
          });
        if (url.includes("api.mangadex.org/cover?"))
          return Response.json({ response: "collection", data: [] });
        if (url.endsWith("/api/Series/metadata"))
          summary = JSON.parse(String(init?.body)).seriesMetadata.summary;
        if (url.includes("/api/Series/metadata?"))
          return Response.json({ ...EMPTY_METADATA, summary });
        return serveKavita(input, init);
      };
      const denied = Object.assign(new Error("Permission denied"), {
        code: "EACCES",
        syscall: failure,
        path: files[1],
      });
      const open = fs.promises.open;
      const rename = fs.promises.rename;
      const blocked =
        failure === "open"
          ? t.mock.method(
              fs.promises,
              "open",
              async (...args: Parameters<typeof open>) => {
                if (args[0] === files[1]) throw denied;
                return open(...args);
              }
            )
          : t.mock.method(
              fs.promises,
              "rename",
              async (...args: Parameters<typeof rename>) => {
                if (args[1] === files[1]) throw denied;
                return rename(...args);
              }
            );

      const warnings: string[] = [];
      const apply = runJob(
        makeJob(921, {
          seriesId: 42,
          providerId: "mangadex",
          providerSeriesId: mangaId,
          excludedFields: ["url"],
          cover: false,
        }),
        (level, message) => {
          if (level === "warn") warnings.push(message);
        }
      );
      if (failure === "open") {
        const result = await apply;
        assert.equal(result.failed, 0);
        assert.equal(result.warnings, 1);
        assert.match(
          warnings[0],
          /Title was not changed.*CBZ.*mounted and accessible/i
        );
        assert.ok(warnings[0].includes(dir));
        assert.equal(summary, "Selected summary");
      } else {
        await assert.rejects(apply, /Permission denied/);
        assert.equal(summary, "Old summary");
      }
      blocked.mock.restore();
      assert.equal(state.currentName, DOWNLOADED_NAME);
      for (const file of files)
        assert.equal(
          parseComicInfo((await readComicInfo(file))!).fields.Series,
          DOWNLOADED_NAME
        );
      const history = await readJson(
        await api.request("/series/42/metadata-history")
      );
      const entry = history.items[0];
      assert.equal(entry.status, failure === "open" ? "completed" : "partial");
      assert.deepEqual(
        entry.changedFields,
        failure === "open" ? ["summary"] : []
      );
      const detail = await readJson(
        await api.request("/series/42/metadata-history/" + entry.id)
      );
      assert.equal(
        detail.archives.length,
        failure === "open" ? 0 : files.length
      );
    }
  );
}

test("a held-back Protected Field is reported as information, not a warning", async () => {
  const { saveFieldPolicy, getFieldPolicy } =
    await import("../src/services/fieldPolicies.js");
  await saveFieldPolicy(42, ["title"], getFieldPolicy(42).revision);
  const logs: { level: string; message: string }[] = [];
  const state = { requests: [] as RequestLog[] };
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = String(input);
    if (
      url.includes(
        "api.mangadex.org/manga/00faf1ea-5086-4d75-9621-5a597e523e21?"
      )
    ) {
      return Response.json({
        data: {
          id: "00faf1ea-5086-4d75-9621-5a597e523e21",
          attributes: {
            title: { "ja-ro": "Live!: Soto de Koubi Shiyou!" },
            status: "completed",
            originalLanguage: "ja",
          },
          relationships: [],
        },
      });
    }
    if (url.includes("api.mangadex.org/cover?"))
      return Response.json({ response: "collection", data: [] });
    return kavitaApplyMock(state, seriesDir, "My Own Title")(input, init);
  }) as typeof fetch;

  try {
    const result = await runJob(
      makeJob(906, {
        seriesId: 42,
        providerId: "mangadex",
        providerSeriesId: "00faf1ea-5086-4d75-9621-5a597e523e21",
        cover: false,
      }),
      (level, message) => logs.push({ level, message })
    );

    assert.equal(result.failed, 0);
    assert.equal(result.warnings, undefined);
    assert.deepEqual(result.keptProtected, ["title"]);
    assert.equal(
      logs.some((entry) => entry.level === "warn"),
      false,
      "protection is the requested outcome, so nothing is logged as a warning"
    );
    assert.ok(
      logs.some(
        (entry) =>
          entry.level === "info" && entry.message === "Kept protected: Title"
      )
    );
    assert.ok(
      logs.some(
        (entry) =>
          entry.level === "success" && entry.message.includes("My Own Title")
      )
    );
  } finally {
    await saveFieldPolicy(42, [], getFieldPolicy(42).revision);
  }
});

test("a rejected selectedTitle fails the job without touching files or the match row", async () => {
  const rejDir = path.join(dataDir, "Rejected Title");
  fs.mkdirSync(rejDir);
  const file = path.join(rejDir, "Chapter 1.cbz");
  fs.writeFileSync(
    file,
    buildZip([
      { name: "page.jpg", data: Buffer.from("image") },
      {
        name: "ComicInfo.xml",
        data: Buffer.from("<ComicInfo><Series>Old Name</Series></ComicInfo>"),
      },
    ])
  );
  const state = { requests: [] as RequestLog[] };
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = String(input);
    if (
      url.includes(
        "api.mangadex.org/manga/001f1dae-a245-4125-9ee3-f8e80c634990?"
      )
    ) {
      return Response.json({
        data: {
          id: "001f1dae-a245-4125-9ee3-f8e80c634990",
          attributes: {
            title: { en: "DH! ~Himorogi Hyaku Yome Gatari~" },
            altTitles: [{ en: "Demon-Hentai - Shrine of One Hundred Wives" }],
            status: "completed",
            originalLanguage: "ja",
          },
          relationships: [],
        },
      });
    }
    if (url.includes("api.mangadex.org/cover?"))
      return Response.json({ response: "collection", data: [] });
    return kavitaApplyMock(state, rejDir, "Old Name")(input, init);
  }) as typeof fetch;

  await assert.rejects(
    runJob(
      makeJob(904, {
        seriesId: 42,
        providerId: "mangadex",
        providerSeriesId: "001f1dae-a245-4125-9ee3-f8e80c634990",
        selectedTitle: "Not A Provider Title",
      }),
      () => {}
    ),
    /selectedTitle is not provided by this metadata source/
  );
  // Validation runs before any side effect: no files rewritten, no rename sent.
  assert.equal(
    parseComicInfo((await readComicInfo(file))!).fields.Series,
    "Old Name"
  );
  assert.equal(
    state.requests.filter((request) =>
      request.url.endsWith("/api/Series/update")
    ).length,
    0
  );
});

test("POST /series/:id/apply enqueues an apply-series job and rejects concurrent applies", async () => {
  // Hold the (otherwise unregistered) handler slot with a gate so the enqueued
  // job stays active while the guard is exercised.
  let release: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  jobQueue.registerHandler(async () => {
    await gate;
    return {};
  });
  globalThis.fetch = kavitaApplyMock(
    { requests: [] },
    seriesDir,
    "Original target"
  );
  try {
    const res = await api.request("/series/42/apply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        providerId: "mangadex",
        providerSeriesId: "001f1dae-a245-4125-9ee3-f8e80c634990",
        selectedTitle: "Demon-Hentai - Shrine of One Hundred Wives",
        excludedFields: ["genres"],
        cover: false,
        score: 0.97,
      }),
    });
    assert.equal(res.status, 200);
    const { id } = await readJson(res);
    const job = jobQueue.get(id)!;
    assert.equal(job.type, "apply-series");
    assert.deepEqual(job.context?.series, [
      { id: 42, name: "Original target" },
    ]);
    // A second apply for the same series while one is active is refused.
    const again = await api.request("/series/42/apply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        providerId: "mangadex",
        providerSeriesId: "001f1dae-a245-4125-9ee3-f8e80c634990",
      }),
    });
    assert.equal(again.status, 409);
  } finally {
    release!();
  }
});

/** A downloaded doujin series whose Kavita title says which release the user owns. */
const DOWNLOADED_NAME =
  "[Shiina] Chijo Monogatari Henshitsusha (Onna) Shutsubotsu Chuu (decensored)";
const PROVIDER_NAME = "Chijo Monogatari Henshitsusha (Onna) Shutsubotsu Chuu";
const LABELLED_NAME = `${PROVIDER_NAME} (decensored)`;

function labelledSeriesFiles(folder: string): string[] {
  const dir = path.join(dataDir, folder);
  fs.mkdirSync(dir, { recursive: true });
  return ["Chapter 1.cbz", "Chapter 2.cbz"].map((name, index) => {
    const file = path.join(dir, name);
    fs.writeFileSync(
      file,
      buildZip([
        { name: "page.jpg", data: Buffer.from(`image-${index}`) },
        {
          name: "ComicInfo.xml",
          data: Buffer.from(
            `<ComicInfo><Title>Chapter ${index + 1}</Title><Series>${DOWNLOADED_NAME}</Series></ComicInfo>`
          ),
        },
      ])
    );
    return file;
  });
}

/** Stub one AniList entry for search and metadata, as the matcher sees it. */
async function stubAnilist(
  titleOptions: string[] = [PROVIDER_NAME],
  /** Tags the Metadata Provider proposes for the series. */
  tags: string[] = []
): Promise<() => void> {
  const { getProvider } = await import("../src/providers/registry.js");
  const { setProviderSetting } = await import("../src/services/settings.js");
  const provider = getProvider("anilist")!;
  const originalSearch = provider.search;
  const originalMetadata = provider.getSeriesMetadata;
  for (const id of ["anilist", "mangadex", "myanimelist"])
    setProviderSetting(id, { enabled: id === "anilist" });
  provider.search = async () => [
    {
      providerId: "anilist",
      providerSeriesId: "777",
      title: PROVIDER_NAME,
      type: "MANGA",
    },
  ];
  provider.getSeriesMetadata = async (id) => ({
    providerId: "anilist",
    providerSeriesId: id,
    title: PROVIDER_NAME,
    titleOptions,
    genres: [],
    tags,
    writers: [],
    artists: [],
  });
  return () => {
    provider.search = originalSearch;
    provider.getSeriesMetadata = originalMetadata;
    for (const id of ["anilist", "mangadex", "myanimelist"])
      setProviderSetting(id, { enabled: true });
  };
}

test("manual Apply & Sync follows the Library Path Mapping for both title writes", async () => {
  const folder = "Mapped title";
  const kavitaRoot = path.join(dataDir, "Kavita root");
  const localRoot = path.join(dataDir, "Local root");
  const files = labelledSeriesFiles(path.join("Local root", folder));
  const namesakes = labelledSeriesFiles(folder);
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: dataDir,
    libraryPathMappings: [{ kavitaPath: kavitaRoot, localPath: localRoot }],
  });
  const restore = await stubAnilist();
  const state = { requests: [] as RequestLog[], currentName: DOWNLOADED_NAME };
  globalThis.fetch = kavitaApplyMock(
    state,
    path.join(kavitaRoot, folder),
    DOWNLOADED_NAME
  );
  try {
    const result = await runJob(
      makeJob(918, {
        seriesId: 42,
        providerId: "anilist",
        providerSeriesId: "777",
        cover: false,
      }),
      () => {}
    );
    assert.equal(result.failed, 0);
    assert.equal(result.warnings, undefined);
    assert.equal(result.titleFilesVerified, 2);
    assert.equal(state.currentName, LABELLED_NAME);
    for (const file of files)
      assert.equal(
        parseComicInfo((await readComicInfo(file))!).fields.Series,
        LABELLED_NAME
      );
    for (const file of namesakes)
      assert.equal(
        parseComicInfo((await readComicInfo(file))!).fields.Series,
        DOWNLOADED_NAME
      );
  } finally {
    restore();
  }
});

test("manual Apply & Sync reports an unavailable mapped mount and preserves both titles", async () => {
  const folder = "Unavailable mapped title";
  const dir = path.join(dataDir, folder);
  const files = labelledSeriesFiles(folder);
  const localRoot = path.join(dataDir, "Unmounted title library");
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: dataDir,
    libraryPathMappings: [{ kavitaPath: dataDir, localPath: localRoot }],
  });
  const restore = await stubAnilist();
  const state = { requests: [] as RequestLog[], currentName: DOWNLOADED_NAME };
  globalThis.fetch = kavitaApplyMock(state, dir, DOWNLOADED_NAME);
  const warnings: string[] = [];
  try {
    const result = await runJob(
      makeJob(919, {
        seriesId: 42,
        providerId: "anilist",
        providerSeriesId: "777",
        cover: false,
      }),
      (level, message) => {
        if (level === "warn") warnings.push(message);
      }
    );
    assert.equal(result.failed, 0);
    assert.equal(result.warnings, 1);
    assert.equal(result.titleFilesUpdated, undefined);
    assert.equal(state.currentName, DOWNLOADED_NAME);
    for (const file of files)
      assert.equal(
        parseComicInfo((await readComicInfo(file))!).fields.Series,
        DOWNLOADED_NAME
      );
    const warning = warnings.find((message) =>
      message.includes(path.join(localRoot, folder))
    );
    assert.match(warning ?? "", /mapped folder.*unavailable.*mounted/i);
  } finally {
    restore();
  }
});

for (const type of ["match-series", "sync-series"] as const) {
  test(`${type} skips both title writes when only a guessed folder exists`, async () => {
    const folder = `Guessed ${type}`;
    const files = labelledSeriesFiles(folder);
    const restore = await stubAnilist([PROVIDER_NAME], ["Selected tag"]);
    const state = {
      requests: [] as RequestLog[],
      currentName: DOWNLOADED_NAME,
    };
    globalThis.fetch = kavitaApplyMock(
      state,
      path.join(dataDir, "not-mounted", folder),
      DOWNLOADED_NAME
    );
    const warnings: string[] = [];
    try {
      const result = await runJob(
        { ...makeJob(920, { seriesId: 42, seriesIds: [42] }), type },
        (level, message) => {
          if (level === "warn") warnings.push(message);
        }
      );
      assert.equal(result.matched, 1);
      assert.equal(result.failed, 0);
      assert.equal(state.currentName, DOWNLOADED_NAME);
      for (const file of files)
        assert.equal(
          parseComicInfo((await readComicInfo(file))!).fields.Series,
          DOWNLOADED_NAME
        );
      assert.match(
        warnings.join("\n"),
        /Library Path Mapping in Settings → Kavita → Kavita library folders/
      );
      assert.ok(
        state.requests.some(
          (request) =>
            request.url.endsWith("/api/Series/metadata") &&
            JSON.parse(String(request.init?.body)).seriesMetadata.tags.some(
              (tag: { title: string }) => tag.title === "Selected tag"
            )
        )
      );
    } finally {
      restore();
    }
  });

  test(`${type === "match-series" ? "auto-match" : "automatic sync"} keeps the Edition Label in Kavita and every chapter`, async () => {
    const dir = path.join(dataDir, `Labelled ${type}`);
    const files = labelledSeriesFiles(`Labelled ${type}`);
    const restore = await stubAnilist();
    const state = { requests: [] as RequestLog[] };
    globalThis.fetch = kavitaApplyMock(state, dir, DOWNLOADED_NAME);
    try {
      await runJob(
        {
          ...makeJob(910, { seriesId: 42, seriesIds: [42] }),
          type,
        },
        () => {}
      );
    } finally {
      restore();
    }
    for (const file of files)
      assert.equal(
        parseComicInfo((await readComicInfo(file))!).fields.Series,
        LABELLED_NAME
      );
    const renames = state.requests
      .filter((request) => request.url.endsWith("/api/Series/update"))
      .map((request) => JSON.parse(String(request.init?.body)).name);
    assert.deepEqual(renames, [LABELLED_NAME]);
  });
}

test("series title choices default to the labelled title and still offer the plain one", async () => {
  const restore = await stubAnilist([PROVIDER_NAME, "Chijo Monogatari"]);
  globalThis.fetch = kavitaApplyMock(
    { requests: [] },
    seriesDir,
    DOWNLOADED_NAME
  );
  try {
    const res = await api.request("/series/42/candidates/anilist/777");
    assert.equal(res.status, 200);
    const body = await readJson(res);
    assert.equal(body.title, PROVIDER_NAME, "provider metadata is unchanged");
    assert.deepEqual(body.titleChoices, {
      options: [
        LABELLED_NAME,
        PROVIDER_NAME,
        "Chijo Monogatari (decensored)",
        "Chijo Monogatari",
      ],
      defaultTitle: LABELLED_NAME,
      editionLabel: "(decensored)",
      notice: null,
      plainTitleChosen: false,
    });
  } finally {
    restore();
  }
});

test("series title choices explain why conflicting labels are not kept", async () => {
  const restore = await stubAnilist();
  globalThis.fetch = kavitaApplyMock(
    { requests: [] },
    seriesDir,
    "Chijo Monogatari [Censored] (Decensored)"
  );
  try {
    const body = await readJson(
      await api.request("/series/42/candidates/anilist/777")
    );
    assert.deepEqual(body.titleChoices.options, [PROVIDER_NAME]);
    assert.equal(body.titleChoices.defaultTitle, PROVIDER_NAME);
    assert.equal(body.titleChoices.editionLabel, null);
    assert.match(
      body.titleChoices.notice,
      /conflicting labels \(\[Censored\], \(Decensored\)\)/
    );
  } finally {
    restore();
  }
});

for (const [selectedTitle, written] of [
  ["Chijo Monogatari (decensored)", "Chijo Monogatari (decensored)"],
  ["Chijo Monogatari", "Chijo Monogatari"],
] as const) {
  test(`manual apply writes the selected title choice "${selectedTitle}"`, async () => {
    const folder = `Manual ${selectedTitle}`;
    const dir = path.join(dataDir, folder);
    const files = labelledSeriesFiles(folder);
    const restore = await stubAnilist([PROVIDER_NAME, "Chijo Monogatari"]);
    const state = { requests: [] as RequestLog[] };
    globalThis.fetch = kavitaApplyMock(state, dir, DOWNLOADED_NAME);
    try {
      const summary = await runJob(
        makeJob(911, {
          seriesId: 42,
          providerId: "anilist",
          providerSeriesId: "777",
          selectedTitle,
          cover: false,
        }),
        () => {}
      );
      assert.equal(summary.failed, 0);
    } finally {
      restore();
    }
    for (const file of files)
      assert.equal(
        parseComicInfo((await readComicInfo(file))!).fields.Series,
        written
      );
    const renames = state.requests
      .filter((request) => request.url.endsWith("/api/Series/update"))
      .map((request) => JSON.parse(String(request.init?.body)).name);
    assert.deepEqual(renames, [written]);
  });
}

test("a Protected Title is not written, with or without its Edition Label", async () => {
  const { saveFieldPolicy, getFieldPolicy } =
    await import("../src/services/fieldPolicies.js");
  await saveFieldPolicy(42, ["title"], getFieldPolicy(42).revision);
  const folder = "Protected labelled";
  const dir = path.join(dataDir, folder);
  const files = labelledSeriesFiles(folder);
  const restore = await stubAnilist();
  const state = { requests: [] as RequestLog[] };
  globalThis.fetch = kavitaApplyMock(state, dir, DOWNLOADED_NAME);
  try {
    await runJob(
      {
        ...makeJob(912, { seriesId: 42, seriesIds: [42] }),
        type: "sync-series",
      },
      () => {}
    );
  } finally {
    restore();
    await saveFieldPolicy(42, [], getFieldPolicy(42).revision);
  }
  for (const file of files)
    assert.equal(
      parseComicInfo((await readComicInfo(file))!).fields.Series,
      DOWNLOADED_NAME
    );
  assert.equal(
    state.requests.some(
      (request) =>
        request.url.endsWith("/api/Series/update") &&
        JSON.parse(String(request.init?.body)).name !== undefined
    ),
    false
  );
});

/** Apply a title choice from the identify dialog to a fresh copy of the labelled series. */
async function applyTitleChoice(
  folder: string,
  selectedTitle: string,
  excludedFields?: string[],
  titleOptions?: string[]
): Promise<string[]> {
  const dir = path.join(dataDir, folder);
  labelledSeriesFiles(folder);
  const restore = await stubAnilist(titleOptions);
  const state = { requests: [] as RequestLog[] };
  globalThis.fetch = kavitaApplyMock(state, dir, DOWNLOADED_NAME);
  try {
    const summary = await runJob(
      makeJob(913, {
        seriesId: 42,
        providerId: "anilist",
        providerSeriesId: "777",
        selectedTitle,
        excludedFields,
        cover: false,
      }),
      () => {}
    );
    assert.equal(summary.failed, 0);
  } finally {
    restore();
  }
  return state.requests
    .filter((request) => request.url.endsWith("/api/Series/update"))
    .map((request) => JSON.parse(String(request.init?.body)).name);
}

test("Apply writes the same XML-safe title to Kavita and every archive", async () => {
  const title = "Copper\u0001 Lantern";
  const folder = "XML-safe title";
  const names = await applyTitleChoice(folder, title, [], [title]);
  assert.deepEqual(names, ["Copper Lantern"]);
  for (const chapter of ["Chapter 1.cbz", "Chapter 2.cbz"]) {
    const xml = await readComicInfo(path.join(dataDir, folder, chapter));
    assert.equal(parseComicInfo(xml!).fields.Series, "Copper Lantern");
  }
});

test("Apply rejects a title with no XML-safe text before editing archives", async () => {
  const title = "\u0001";
  await assert.rejects(
    applyTitleChoice("Invalid title", title, [], [title]),
    /no valid XML characters/
  );
  const xml = await readComicInfo(
    path.join(dataDir, "Invalid title", "Chapter 1.cbz")
  );
  assert.equal(parseComicInfo(xml!).fields.Series, DOWNLOADED_NAME);
});

async function seriesTitleChoicesFor(name: string) {
  const restore = await stubAnilist();
  globalThis.fetch = kavitaApplyMock({ requests: [] }, seriesDir, name);
  try {
    return (
      await readJson(await api.request("/series/42/candidates/anilist/777"))
    ).titleChoices;
  } finally {
    restore();
  }
}

test("applying the plain title is remembered: the series' title choices default to it", async () => {
  await applyTitleChoice("Remembered plain", PROVIDER_NAME);
  // Choosing it again keeps the choice.
  await applyTitleChoice("Remembered plain again", PROVIDER_NAME);
  const choices = await seriesTitleChoicesFor(DOWNLOADED_NAME);
  assert.deepEqual(choices, {
    options: [LABELLED_NAME, PROVIDER_NAME],
    defaultTitle: PROVIDER_NAME,
    editionLabel: "(decensored)",
    notice: null,
    plainTitleChosen: true,
  });
});

for (const type of ["match-series", "sync-series"] as const) {
  test(`${type === "match-series" ? "auto-match" : "automatic sync"} keeps a remembered plain title even when a kept label applies`, async () => {
    await applyTitleChoice(`Plain before ${type}`, PROVIDER_NAME);
    // The Kavita title still carries its Edition Label (renamed back by hand).
    const folder = `Plain ${type}`;
    const dir = path.join(dataDir, folder);
    const files = labelledSeriesFiles(folder);
    const restore = await stubAnilist();
    const state = { requests: [] as RequestLog[] };
    globalThis.fetch = kavitaApplyMock(state, dir, DOWNLOADED_NAME);
    try {
      await runJob(
        { ...makeJob(914, { seriesId: 42, seriesIds: [42] }), type },
        () => {}
      );
    } finally {
      restore();
    }
    for (const file of files)
      assert.equal(
        parseComicInfo((await readComicInfo(file))!).fields.Series,
        PROVIDER_NAME
      );
    const renames = state.requests
      .filter((request) => request.url.endsWith("/api/Series/update"))
      .map((request) => JSON.parse(String(request.init?.body)).name);
    assert.deepEqual(renames, [PROVIDER_NAME]);
    assert.equal(
      (await seriesTitleChoicesFor(DOWNLOADED_NAME)).plainTitleChosen,
      true,
      "the automatic write keeps the choice"
    );
  });
}

test("applying a labelled title clears the plain-title choice, so later syncs add the label again", async () => {
  await applyTitleChoice("Plain then labelled 1", PROVIDER_NAME);
  assert.deepEqual(
    await applyTitleChoice("Plain then labelled 2", LABELLED_NAME),
    [LABELLED_NAME]
  );
  const choices = await seriesTitleChoicesFor(DOWNLOADED_NAME);
  assert.equal(choices.plainTitleChosen, false);
  assert.equal(choices.defaultTitle, LABELLED_NAME);
  const folder = "Labelled sync after clearing";
  const dir = path.join(dataDir, folder);
  labelledSeriesFiles(folder);
  const restore = await stubAnilist();
  const state = { requests: [] as RequestLog[] };
  globalThis.fetch = kavitaApplyMock(state, dir, DOWNLOADED_NAME);
  try {
    await runJob(
      {
        ...makeJob(915, { seriesId: 42, seriesIds: [42] }),
        type: "sync-series",
      },
      () => {}
    );
  } finally {
    restore();
  }
  assert.deepEqual(
    state.requests
      .filter((request) => request.url.endsWith("/api/Series/update"))
      .map((request) => JSON.parse(String(request.init?.body)).name),
    [LABELLED_NAME]
  );
});

test("an apply that leaves the title out does not change the plain-title choice", async () => {
  await applyTitleChoice("Title left out", PROVIDER_NAME, ["title"]);
  assert.equal(
    (await seriesTitleChoicesFor(DOWNLOADED_NAME)).plainTitleChosen,
    false
  );
});

/** A downloaded series whose title states no edition. */
const UNLABELLED_NAME =
  "[Shiina] Chijo Monogatari Henshitsusha (Onna) Shutsubotsu Chuu";

test("automatic sync adds an Edition Label from the series' decensored tag in Kavita and every chapter", async () => {
  const folder = "Tag labelled";
  const dir = path.join(dataDir, folder);
  const files = labelledSeriesFiles(folder);
  const restore = await stubAnilist();
  const state = { requests: [] as RequestLog[] };
  globalThis.fetch = kavitaApplyMock(state, dir, UNLABELLED_NAME, [
    "Big Breasts",
    "decensored",
  ]);
  try {
    await runJob(
      {
        ...makeJob(913, { seriesId: 42, seriesIds: [42] }),
        type: "sync-series",
      },
      () => {}
    );
  } finally {
    restore();
  }
  const written = `${PROVIDER_NAME} (Decensored)`;
  for (const file of files)
    assert.equal(
      parseComicInfo((await readComicInfo(file))!).fields.Series,
      written
    );
  const renames = state.requests
    .filter((request) => request.url.endsWith("/api/Series/update"))
    .map((request) => JSON.parse(String(request.init?.body)).name);
  assert.deepEqual(renames, [written]);
});

test("series title choices label from the series' Kavita tags, not the provider's proposed tags", async () => {
  const restore = await stubAnilist([PROVIDER_NAME], ["uncensored"]);
  try {
    globalThis.fetch = kavitaApplyMock(
      { requests: [] },
      seriesDir,
      UNLABELLED_NAME
    );
    const untagged = await readJson(
      await api.request("/series/42/candidates/anilist/777")
    );
    assert.deepEqual(untagged.titleChoices.options, [PROVIDER_NAME]);
    assert.equal(untagged.titleChoices.editionLabel, null);

    globalThis.fetch = kavitaApplyMock(
      { requests: [] },
      seriesDir,
      UNLABELLED_NAME,
      ["other:uncensored"]
    );
    const tagged = await readJson(
      await api.request("/series/42/candidates/anilist/777")
    );
    assert.deepEqual(tagged.titleChoices, {
      options: [`${PROVIDER_NAME} (Uncensored)`, PROVIDER_NAME],
      defaultTitle: `${PROVIDER_NAME} (Uncensored)`,
      editionLabel: "(Uncensored)",
      notice: null,
      plainTitleChosen: false,
    });
  } finally {
    restore();
  }
});

test("a remembered plain title also keeps automatic syncs from adding a tag-derived label", async () => {
  const folder = "Plain tagged";
  const dir = path.join(dataDir, folder);
  const files = labelledSeriesFiles(folder);
  const restore = await stubAnilist();
  try {
    globalThis.fetch = kavitaApplyMock({ requests: [] }, dir, UNLABELLED_NAME, [
      "decensored",
    ]);
    const summary = await runJob(
      makeJob(916, {
        seriesId: 42,
        providerId: "anilist",
        providerSeriesId: "777",
        selectedTitle: PROVIDER_NAME,
        cover: false,
      }),
      () => {}
    );
    assert.equal(summary.failed, 0);
    const state = { requests: [] as RequestLog[] };
    globalThis.fetch = kavitaApplyMock(state, dir, UNLABELLED_NAME, [
      "decensored",
    ]);
    await runJob(
      {
        ...makeJob(917, { seriesId: 42, seriesIds: [42] }),
        type: "sync-series",
      },
      () => {}
    );
    assert.deepEqual(
      state.requests
        .filter((request) => request.url.endsWith("/api/Series/update"))
        .map((request) => JSON.parse(String(request.init?.body)).name),
      [PROVIDER_NAME]
    );
  } finally {
    restore();
  }
  for (const file of files)
    assert.equal(
      parseComicInfo((await readComicInfo(file))!).fields.Series,
      PROVIDER_NAME
    );
});

/** Resolves once `ready` settles, failing loudly if it never does. */
async function whenSeen(ready: Promise<void>, what: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      ready,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${what} did not start in the meantime`)),
          2_000
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Stub AniList's metadata fetch for one Apply & Sync, reporting when it starts. */
async function stubAnilistMetadata(
  meta: Partial<import("../src/providers/types.js").SeriesMetadata>,
  onFetch?: () => void
): Promise<() => void> {
  const { getProvider } = await import("../src/providers/registry.js");
  const provider = getProvider("anilist")!;
  const original = provider.getSeriesMetadata;
  provider.getSeriesMetadata = async (id) => {
    onFetch?.();
    return {
      providerId: "anilist",
      providerSeriesId: id,
      title: PROVIDER_NAME,
      genres: [],
      tags: [],
      writers: [],
      artists: [],
      ...meta,
    };
  };
  return () => {
    provider.getSeriesMetadata = original;
  };
}

const applyPayload = {
  seriesId: 42,
  providerId: "anilist",
  providerSeriesId: "777",
  selectedTitle: PROVIDER_NAME,
  cover: false,
};

test("Apply & Sync fetches Metadata Provider metadata while the Kavita series read is pending", async () => {
  const folder = "Concurrent reads";
  labelledSeriesFiles(folder);
  const providerFetch = Promise.withResolvers<void>();
  const restore = await stubAnilistMetadata({}, providerFetch.resolve);
  const mock = kavitaApplyMock(
    { requests: [] },
    path.join(dataDir, folder),
    DOWNLOADED_NAME
  );
  globalThis.fetch = (async (input: string | URL | Request, init) => {
    if (String(input).endsWith("/api/Series/42"))
      await whenSeen(providerFetch.promise, "The Metadata Provider fetch");
    return mock(input, init);
  }) as typeof fetch;
  try {
    const summary = await runJob(makeJob(920, applyPayload), () => {});
    assert.equal(summary.failed, 0, String(summary.errors));
    assert.equal(summary.matched, 1);
  } finally {
    restore();
  }
});

test("Apply & Sync resolves Kavita people while the title is being written", async () => {
  const folder = "Concurrent people";
  labelledSeriesFiles(folder);
  const restore = await stubAnilistMetadata({
    writers: ["Concurrent Writer"],
    artists: ["Concurrent Writer"],
  });
  const mock = kavitaApplyMock(
    { requests: [] },
    path.join(dataDir, folder),
    DOWNLOADED_NAME
  );
  const personLookup = Promise.withResolvers<void>();
  const requests: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init) => {
    const url = String(input);
    requests.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
    if (url.includes("/api/Person?")) {
      personLookup.resolve();
      return Response.json(null);
    }
    if (url.endsWith("/api/Series/update"))
      await whenSeen(personLookup.promise, "Kavita person resolution");
    return mock(input, init);
  }) as typeof fetch;
  try {
    const summary = await runJob(makeJob(921, applyPayload), () => {});
    assert.equal(summary.failed, 0, String(summary.errors));
    assert.ok(summary.pushed?.includes("name"));
    assert.ok(summary.pushed?.includes("writers"));
  } finally {
    restore();
  }
  // People still resolve before the metadata write that references them.
  assert.ok(
    requests.indexOf("GET /api/Person") <
      requests.indexOf("POST /api/Series/metadata")
  );
});

test("Apply & Sync reads Kavita series metadata once before and once after its writes", async () => {
  const folder = "Counted reads";
  const files = labelledSeriesFiles(folder);
  const restore = await stubAnilistMetadata({
    summary: "Provider summary",
    tags: ["Provider tag"],
  });
  const state = { requests: [] as RequestLog[] };
  globalThis.fetch = kavitaApplyMock(
    state,
    path.join(dataDir, folder),
    UNLABELLED_NAME,
    ["decensored"]
  );
  try {
    const summary = await runJob(
      makeJob(922, { ...applyPayload, selectedTitle: undefined }),
      () => {}
    );
    assert.equal(summary.failed, 0, String(summary.errors));
  } finally {
    restore();
  }
  const gets = (pathname: string) =>
    state.requests.filter(
      (request) =>
        (request.init?.method ?? "GET") === "GET" &&
        new URL(request.url).pathname === pathname
    ).length;
  // One read before the writes, one to verify the rename, one after for history.
  assert.equal(gets("/api/Series/metadata"), 2);
  assert.equal(gets("/api/Series/42"), 4);
  // Same outcome: the Edition Label comes from the series' Kavita tags...
  const labelled = `${PROVIDER_NAME} (Decensored)`;
  for (const file of files)
    assert.equal(
      parseComicInfo((await readComicInfo(file))!).fields.Series,
      labelled
    );
  assert.deepEqual(
    state.requests
      .filter((request) => request.url.endsWith("/api/Series/update"))
      .map((request) => JSON.parse(String(request.init?.body)).name),
    [labelled]
  );
  // ...the provider tags merge into them...
  const [write] = state.requests.filter(
    (request) =>
      request.url.endsWith("/api/Series/metadata") &&
      request.init?.method === "POST"
  );
  assert.deepEqual(
    JSON.parse(String(write.init?.body)).seriesMetadata.tags.map(
      (tag: { title: string }) => tag.title
    ),
    ["decensored", "Provider tag"]
  );
  // ...and history records the series as it was before the apply.
  const operation = getDb()
    .select()
    .from(schema.metadataOperations)
    .where(eq(schema.metadataOperations.jobId, 922))
    .get()!;
  const before = JSON.parse(operation.beforeJson);
  assert.equal(before.fields.title.value, UNLABELLED_NAME);
  assert.deepEqual(
    before.fields.tags.value.map((tag: { title: string }) => tag.title),
    ["decensored"]
  );
});
