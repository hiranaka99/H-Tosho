import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { setCookie } from "hono/cookie";
import { eq, like } from "drizzle-orm";
import type { DoujinSearchResult } from "../../server/src/downloader/types.js";
import { WEB_APP_HEADER } from "../../server/src/contracts/webApp.js";
import { E2E_ORIGIN, E2E_PORT } from "./e2ePort.js";

// A fresh DB, no download workers or schedulers. Only explicitly targeted F1
// fixture checks and fixture Better Edition Searches may execute through the
// real Task handler; all other jobs fail closed.
process.env.HTOSHO_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-e2e-")
);
process.env.HTOSHO_UPDATE_CHECK_DISABLED = "1";
const { initDb, schema } = await import("../../server/src/db/index.js");
const { addWatchedSearch } =
  await import("../../server/src/services/watchedSearches.js");
const { createApp } = await import("../../server/src/app.js");
const { setKavitaConnection, setDoujinFeatures } =
  await import("../../server/src/services/settings.js");
const db = initDb();
setDoujinFeatures(true);
const historyWatch = addWatchedSearch("hitomi", "artist:history-test");
const otherWatch = addWatchedSearch("nhentai", "artist:other-history");
db.insert(schema.watchedSearchNew)
  .values(
    Array.from({ length: 13 }, (_, index) => ({
      searchId: index === 12 ? otherWatch.id : historyWatch.id,
      source: index === 12 ? "nhentai" : "hitomi",
      query: index === 12 ? otherWatch.query : historyWatch.query,
      watchLabel: index === 12 ? otherWatch.query : historyWatch.query,
      galleryId: `history-${index + 1}`,
      title: `History gallery ${index + 1}`,
      artistsJson: JSON.stringify(["History Artist"]),
      language: "English",
      pageCount: 24 + index,
      foundAt: new Date(Date.UTC(2026, 9, 1, 0, index)).toISOString(),
      reviewedAt: index % 2 === 0 ? "2026-10-02T00:00:00Z" : null,
    }))
  )
  .run();

// Only the F1 browser scenario's isolated queries use this local provider fixture.
// All Following HTTP routes, Tasks, revisions and persistence remain genuine.
// Dynamic import preserves the test module-loading boundary: providers import
// settings/DB modules that must snapshot the temporary data directory above.
const { doujinProviders } =
  await import("../../server/src/downloader/providers.js");
const originalHitomi = doujinProviders.hitomi;
const followingChecks = new Map<string, number>();
// Deterministic unified-search fixtures. The unified aggregator calls
// `searchChunk` (not `search`), so both lanes are stubbed there; every other
// query still fails closed, keeping all Following/real-provider behavior live.
const UNIFIED_OK = "artist:e2e-unified";
const UNIFIED_PARTIAL = "artist:e2e-unified-partial";
const unifiedChunk = (items: DoujinSearchResult[]) => ({
  items,
  nextCursor: null,
  exhausted: true,
  total: items.length,
});
// Better Edition Search fixture: for the fixture artists only, Hitomi answers
// the paged search with one decensored edition and nHentai with nothing. The
// "better" artist's answer waits until the scenario releases it, so a search
// can be observed while it runs.
const BETTER_ARTIST = /e2e[_ ]better[_ ]artist[_ ](desktop|mobile)/i;
const QUIET_ARTIST = /e2e[_ ]quiet[_ ]artist[_ ](desktop|mobile)/i;
const betterEditionGates = new Map<
  string,
  { held: Promise<void>; release: () => void }
>();
function heldGate(): { held: Promise<void>; release: () => void } {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { held, release };
}
const betterEditionGallery = (project: string) => ({
  source: "hitomi" as const,
  galleryId: `e2e-better-${project}`,
  title: `Lantern Keeper ${project} [Decensored]`,
  language: "english",
  tags: ["uncensored"],
  artists: [`E2E Better Artist ${project}`],
  pageCount: 20,
  url: `https://hitomi.la/doujinshi/e2e-better-${project}.html`,
});
// E-Hentai is searched only while an account is saved. It then answers the
// "better" artist with an uncensored edition that lives on ExHentai.
const betterEditionEhentaiGallery = (project: string) => {
  const gid = `${project === "desktop" ? 95 : 96}00001`;
  return {
    source: "ehentai" as const,
    galleryId: `${gid}-abcdef0150`,
    title: `Lantern Keeper ${project} [Uncensored]`,
    language: "english",
    tags: ["uncensored"],
    artists: [`E2E Better Artist ${project}`],
    pageCount: 20,
    url: `https://exhentai.org/g/${gid}/abcdef0150/`,
  };
};
doujinProviders.hitomi = {
  ...originalHitomi,
  async searchPage(query, offset, limit, _sort, opts) {
    const project = BETTER_ARTIST.exec(query)?.[1];
    if (!project && !QUIET_ARTIST.test(query))
      throw new Error("Live provider queries are disabled in browser tests");
    if (!project) return { items: [], total: 0 };
    const gate = betterEditionGates.get(project);
    if (gate)
      await Promise.race([
        gate.held,
        new Promise((_resolve, reject) =>
          opts?.signal?.addEventListener("abort", () =>
            reject(new Error("Fixture search cancelled"))
          )
        ),
      ]);
    const items = [betterEditionGallery(project)];
    return { items: items.slice(offset, offset + limit), total: items.length };
  },
  async search(query) {
    if (!/^artist:e2e-(following|discord)-(desktop|mobile)$/.test(query))
      throw new Error("Live provider queries are disabled in browser tests");
    const attempt = (followingChecks.get(query) ?? 0) + 1;
    followingChecks.set(query, attempt);
    if (query.includes("e2e-following") && attempt === 2)
      throw new Error("Fixture provider unavailable");
    const count = query.includes("e2e-discord")
      ? Math.max(0, attempt - 1)
      : attempt === 1
        ? 1
        : attempt - 1;
    return Array.from({ length: count }, (_, index) => ({
      source: "hitomi" as const,
      galleryId: `${query}-${index}`,
      title: `Following fixture gallery ${index}`,
      tags: [],
      artists: ["Following Fixture Artist"],
      pageCount: 28,
    }));
  },
  async searchChunk(query, _cursor, limit, _sort, _opts, _signal) {
    if (query === UNIFIED_OK || query === UNIFIED_PARTIAL) {
      const items =
        query === UNIFIED_OK
          ? [
              {
                source: "hitomi" as const,
                galleryId: "e2e-unified-1",
                title: "Unified Fixture Work",
                language: "English",
                tags: [],
                artists: ["Unified Fixture Artist"],
                pageCount: 42,
                url: "https://hitomi.la/doujinshi/e2e-unified-1.html",
              },
              {
                source: "hitomi" as const,
                galleryId: "e2e-unified-2",
                title: "Unified Fixture Second",
                language: "English",
                tags: [],
                artists: ["Unified Fixture Artist"],
                pageCount: 17,
                url: "https://hitomi.la/doujinshi/e2e-unified-2.html",
              },
            ]
          : [
              {
                source: "hitomi" as const,
                galleryId: "e2e-unified-p-1",
                title: "Unified Fixture Partial",
                language: "English",
                tags: [],
                artists: ["Unified Fixture Artist"],
                pageCount: 9,
                url: "https://hitomi.la/doujinshi/e2e-unified-p-1.html",
              },
            ];
      return unifiedChunk(items.slice(0, limit));
    }
    throw new Error("Live provider queries are disabled in browser tests");
  },
  async getGallery(idOrUrl) {
    const fixture: Record<
      string,
      { title: string; language: string; pageCount: number }
    > = {
      "e2e-unified-1": {
        title: "Unified Fixture Work",
        language: "English",
        pageCount: 42,
      },
      "e2e-unified-2": {
        title: "Unified Fixture Second",
        language: "English",
        pageCount: 17,
      },
      "e2e-unified-p-1": {
        title: "Unified Fixture Partial",
        language: "English",
        pageCount: 9,
      },
    };
    const better = /e2e-better-(desktop|mobile)/.exec(idOrUrl)?.[1];
    if (better) return { ...betterEditionGallery(better), pages: [] };
    const hit = Object.entries(fixture).find(([id]) => idOrUrl.includes(id));
    if (hit) {
      const [galleryId, meta] = hit;
      return {
        source: "hitomi" as const,
        galleryId,
        url: `https://hitomi.la/doujinshi/${galleryId}.html`,
        pages: [],
        ...meta,
        tags: [],
        artists: ["Unified Fixture Artist"],
      };
    }
    throw new Error("Live gallery requests are disabled in browser tests");
  },
};
doujinProviders.nhentai = {
  ...doujinProviders.nhentai,
  async search() {
    throw new Error("Live provider queries are disabled in browser tests");
  },
  async searchPage(query) {
    if (!BETTER_ARTIST.test(query) && !QUIET_ARTIST.test(query))
      throw new Error("Live provider queries are disabled in browser tests");
    return { items: [], total: 0 };
  },
  async searchChunk(query, _cursor, _limit, _sort, _opts, _signal) {
    if (query === `artist:"e2e-unified"`) {
      // Same fingerprint as hitomi's e2e-unified-1: groups into one entry.
      return unifiedChunk([
        {
          source: "nhentai" as const,
          galleryId: "e2e-unified-nh-1",
          title: "Unified Fixture Work [Digital]",
          language: "english",
          tags: [],
          artists: ["Unified Fixture Artist"],
          pageCount: 42,
          url: "https://nhentai.net/g/100001/",
        },
      ]);
    }
    if (query === UNIFIED_PARTIAL)
      throw new Error("Fixture provider unavailable");
    throw new Error("Live provider queries are disabled in browser tests");
  },
  async getGallery(idOrUrl) {
    if (idOrUrl.includes("e2e-unified-nh-1")) {
      return {
        source: "nhentai" as const,
        galleryId: "e2e-unified-nh-1",
        title: "Unified Fixture Work [Digital]",
        language: "english",
        tags: [],
        artists: ["Unified Fixture Artist"],
        pageCount: 42,
        url: "https://nhentai.net/g/100001/",
        pages: [],
      };
    }
    throw new Error("Live gallery requests are disabled in browser tests");
  },
};
// E-Hentai Following fixture: a native search and its watch checks, for
// `artist:e2e-ehentai-<project>` only. A saved watch query names its language,
// so a check is told apart from the Downloader search by that term. The first
// check seeds one gallery; later checks add a second, ExHentai-only find.
const EHENTAI_FIXTURE = /^artist:e2e-ehentai-(desktop|mobile)$/;
const EHENTAI_WATCH_FIXTURE =
  /^artist:e2e-ehentai-(desktop|mobile) language:"english\$"$/;
const ehentaiFixtureGallery = (project: string, n: number) => {
  const gid = `${project === "desktop" ? 93 : 94}0000${n}`;
  return {
    source: "ehentai" as const,
    galleryId: `${gid}-abcdef012${n}`,
    title: `E-Hentai fixture gallery ${project} ${n}`,
    language: "english",
    tags: [],
    artists: ["E-Hentai Fixture Artist"],
    pageCount: 20,
    url: `https://${n === 0 ? "e-hentai" : "exhentai"}.org/g/${gid}/abcdef012${n}/`,
  };
};
doujinProviders.ehentai = {
  ...doujinProviders.ehentai,
  async search(query) {
    const project = (EHENTAI_FIXTURE.exec(query) ??
      EHENTAI_WATCH_FIXTURE.exec(query))?.[1];
    if (!project)
      throw new Error("Live provider queries are disabled in browser tests");
    if (EHENTAI_FIXTURE.test(query)) return [ehentaiFixtureGallery(project, 0)];
    const attempt = (followingChecks.get(query) ?? 0) + 1;
    followingChecks.set(query, attempt);
    return Array.from({ length: Math.min(attempt, 2) }, (_, n) =>
      ehentaiFixtureGallery(project, n)
    );
  },
  // The Downloader pages E-Hentai searches; only the Downloader fixture query
  // pages, so watch checks keep counting attempts through `search`.
  async searchPage(query, offset, limit) {
    // A Better Edition Search for the fixture artists.
    const better = BETTER_ARTIST.exec(query)?.[1];
    if (better || QUIET_ARTIST.test(query)) {
      const found = better ? [betterEditionEhentaiGallery(better)] : [];
      return {
        items: found.slice(offset, offset + limit),
        total: found.length,
      };
    }
    const project = EHENTAI_FIXTURE.exec(query)?.[1];
    if (!project)
      throw new Error("Live provider queries are disabled in browser tests");
    const items = [ehentaiFixtureGallery(project, 0)];
    return { items: items.slice(offset, offset + limit), total: items.length };
  },
  async searchChunk() {
    throw new Error("Live provider queries are disabled in browser tests");
  },
  // Duplicate review resolves the Better Edition Search fixture's find by its
  // link from metadata alone; a download resolves its pages.
  async getGalleryMetadata(idOrUrl) {
    return betterEditionEhentaiByLink(idOrUrl);
  },
  async getGallery(idOrUrl) {
    return { ...betterEditionEhentaiByLink(idOrUrl), pages: [] };
  },
};
function betterEditionEhentaiByLink(idOrUrl: string) {
  const better = (["desktop", "mobile"] as const)
    .map(betterEditionEhentaiGallery)
    .find((gallery) => gallery.url === idOrUrl);
  if (better) return better;
  throw new Error("Live gallery requests are disabled in browser tests");
}
const webDist = fileURLToPath(new URL("../dist/", import.meta.url));
if (!fs.existsSync(path.join(webDist, "index.html")))
  throw new Error("Run npm run build before the browser tests.");
const app = new Hono();
// Fast test-only session issuer: inserts a valid session row without scrypt so
// specs that aren't testing the login form skip UI sign-in overhead.
app.post("/__fixture/auth-session", (c) => {
  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  db.insert(schema.authSessions)
    .values({ tokenHash, expiresAt: Date.now() + 30 * 24 * 60 * 60_000 })
    .run();
  setCookie(c, "htosho_session", token, {
    httpOnly: true,
    sameSite: "Strict",
    path: "/",
    maxAge: 30 * 24 * 60 * 60,
  });
  return c.json({ ok: true });
});
const { requireAuth } = await import("../../server/src/services/auth.js");
app.use("/api/__test/*", requireAuth);
// Deferred imports preserve the temporary DB module-loading boundary above.
// Register only bounded Following fixture checks, never metadata/download jobs.
const { jobQueue } = await import("../../server/src/jobs/queue.js");
const { runJob } = await import("../../server/src/jobs/executor.js");
jobQueue.registerHandler((job, log, signal) => {
  if (
    job.type === "find-better-editions" &&
    (betterEditionSeries.has(Number(job.payload.seriesId)) ||
      // A search over libraries may cover the fixture library and no other.
      (Array.isArray(job.payload.libraryIds) &&
        job.payload.libraryIds.every((id) => id === BETTER_EDITIONS_LIBRARY)))
  )
    return runJob(job, log, signal);
  const ids = job.payload.watchIds;
  if (
    job.type !== "check-watched-searches" ||
    !Array.isArray(ids) ||
    ids.length !== 1 ||
    !Number.isSafeInteger(ids[0])
  )
    throw new Error("Non-fixture Task execution is disabled in browser tests");
  const watch = db
    .select({ query: schema.watchedSearches.query })
    .from(schema.watchedSearches)
    .where(eq(schema.watchedSearches.id, ids[0]))
    .get();
  if (
    !watch ||
    !(
      /^artist:e2e-(following|discord)-(desktop|mobile)$/.test(watch.query) ||
      EHENTAI_WATCH_FIXTURE.test(watch.query)
    )
  )
    throw new Error("Non-fixture watch execution is disabled in browser tests");
  return runJob(job, log, signal);
});
app.delete("/api/__test/following/:project", (c) => {
  const project = c.req.param("project");
  if (project !== "desktop" && project !== "mobile")
    return c.json({ error: "Unknown fixture" }, 400);
  const query = `artist:e2e-following-${project}`;
  const fixtureWatch = db
    .select({ id: schema.watchedSearches.id })
    .from(schema.watchedSearches)
    .where(eq(schema.watchedSearches.query, query))
    .get();
  if (fixtureWatch) {
    for (const job of jobQueue.active()) {
      if (
        job.type === "check-watched-searches" &&
        job.payload.watchIds?.includes(fixtureWatch.id)
      )
        jobQueue.cancel(job.id);
    }
  }
  db.transaction((tx) => {
    tx.delete(schema.watchedSearchNew)
      .where(eq(schema.watchedSearchNew.query, query))
      .run();
    tx.delete(schema.watchedSearchSeen)
      .where(like(schema.watchedSearchSeen.galleryId, `${query}-%`))
      .run();
    tx.delete(schema.watchedSearches)
      .where(eq(schema.watchedSearches.query, query))
      .run();
    tx.delete(schema.watchedSearchFolders)
      .where(like(schema.watchedSearchFolders.name, `F1 ${project} %`))
      .run();
  });
  followingChecks.delete(query);
  return c.json({ ok: true });
});

app.delete("/api/__test/ehentai-following/:project", (c) => {
  const project = c.req.param("project");
  if (project !== "desktop" && project !== "mobile")
    return c.json({ error: "Unknown fixture" }, 400);
  const prefix = `artist:e2e-ehentai-${project}`;
  db.transaction((tx) => {
    const ids = tx
      .select({ id: schema.watchedSearches.id })
      .from(schema.watchedSearches)
      .where(like(schema.watchedSearches.query, `${prefix}%`))
      .all()
      .map((row) => row.id);
    for (const id of ids) {
      tx.delete(schema.watchedSearchNew)
        .where(eq(schema.watchedSearchNew.searchId, id))
        .run();
      tx.delete(schema.watchedSearchSeen)
        .where(eq(schema.watchedSearchSeen.searchId, id))
        .run();
      tx.delete(schema.watchedSearches)
        .where(eq(schema.watchedSearches.id, id))
        .run();
    }
  });
  followingChecks.delete(`${prefix} language:"english$"`);
  return c.json({ ok: true });
});

// An E-Hentai watch saved before watch queries named their language: a stored
// row with the bare fixture query. The cleanup route above removes it.
app.post("/api/__test/ehentai-following/:project/older-watch", (c) => {
  const project = c.req.param("project");
  if (project !== "desktop" && project !== "mobile")
    return c.json({ error: "Unknown fixture" }, 400);
  const watch = db
    .insert(schema.watchedSearches)
    .values({ source: "ehentai", query: `artist:e2e-ehentai-${project}` })
    .returning({ id: schema.watchedSearches.id })
    .get();
  return c.json(watch);
});

// Isolated real HTTP webhook for Discord send and Task-history checks.
const deliveryModes = new Map<string, "delivered" | "unknown" | "failed">();
const deliveryPosts = new Map<string, unknown[]>();
app.post("/__fixture/discord/:project", async (c) => {
  const project = c.req.param("project");
  if (!["desktop", "mobile"].includes(project))
    return c.json({ error: "Unknown fixture" }, 404);
  const posts = deliveryPosts.get(project) ?? [];
  posts.push(await c.req.json());
  deliveryPosts.set(project, posts);
  const mode = deliveryModes.get(project) ?? "delivered";
  if (mode === "unknown") return c.body(null, 204);
  if (mode === "failed") return c.json({ error: "Fixture rejected" }, 403);
  return c.json({ id: `fixture-${project}-${posts.length}` });
});
app.post("/api/__test/discord/:project/mode", async (c) => {
  const project = c.req.param("project"),
    body = await c.req.json();
  if (
    !["desktop", "mobile"].includes(project) ||
    !["delivered", "unknown", "failed"].includes(body?.mode)
  )
    return c.json({ error: "Invalid fixture" }, 400);
  deliveryModes.set(project, body.mode);
  return c.json({ ok: true });
});
app.get("/api/__test/discord/:project/posts", (c) =>
  c.json(deliveryPosts.get(c.req.param("project")) ?? [])
);
app.delete("/api/__test/discord/:project", (c) => {
  const project = c.req.param("project");
  if (!["desktop", "mobile"].includes(project))
    return c.json({ error: "Invalid fixture" }, 400);
  const query = `artist:e2e-discord-${project}`;
  db.transaction((tx) => {
    tx.delete(schema.watchedSearchNew)
      .where(eq(schema.watchedSearchNew.query, query))
      .run();
    tx.delete(schema.watchedSearchSeen)
      .where(like(schema.watchedSearchSeen.galleryId, `${query}-%`))
      .run();
    tx.delete(schema.watchedSearches)
      .where(eq(schema.watchedSearches.query, query))
      .run();
  });
  followingChecks.delete(query);
  deliveryPosts.delete(project);
  deliveryModes.delete(project);
  return c.json({ ok: true });
});
// One Following find per Doujin Provider, each with its own gallery link (the
// E-Hentai one on ExHentai), for the find-link download scenario. Rows only;
// no check runs, so no provider is called.
const findLinkQuery = (project: string) => `artist:e2e-find-links-${project}`;
const FIND_LINK_GALLERIES = (project: string) => {
  const n = project === "desktop" ? 1 : 2;
  return [
    {
      source: "hitomi" as const,
      galleryId: `e2e-find-links-${project}`,
      url: `https://hitomi.la/doujinshi/e2e-find-links-${project}.html`,
    },
    {
      source: "nhentai" as const,
      galleryId: `90000${n}`,
      url: `https://nhentai.net/g/90000${n}/`,
    },
    {
      source: "ehentai" as const,
      galleryId: `910000${n}-abcdef012${n}`,
      url: `https://exhentai.org/g/910000${n}/abcdef012${n}/`,
    },
  ];
};
const clearFindLinks = (project: string) => {
  const query = findLinkQuery(project);
  db.transaction((tx) => {
    tx.delete(schema.watchedSearchNew)
      .where(eq(schema.watchedSearchNew.query, query))
      .run();
    tx.delete(schema.watchedSearches)
      .where(eq(schema.watchedSearches.query, query))
      .run();
  });
};
app.post("/api/__test/find-links/:project", (c) => {
  const project = c.req.param("project");
  if (project !== "desktop" && project !== "mobile")
    return c.json({ error: "Unknown fixture" }, 400);
  clearFindLinks(project);
  const query = findLinkQuery(project);
  const finds = FIND_LINK_GALLERIES(project).map((gallery) => {
    // Creating an E-Hentai watch needs a saved E-Hentai account, which this
    // fixture doesn't save, so its watch is a stored row.
    const watch =
      gallery.source === "ehentai"
        ? db
            .insert(schema.watchedSearches)
            .values({ source: gallery.source, query })
            .returning({ id: schema.watchedSearches.id })
            .get()
        : addWatchedSearch(gallery.source, query);
    const title = `Find link ${gallery.source} ${project}`;
    db.insert(schema.watchedSearchNew)
      .values({
        searchId: watch.id,
        source: gallery.source,
        query,
        watchLabel: query,
        galleryId: gallery.galleryId,
        title,
        url: gallery.url,
        artistsJson: JSON.stringify(["Find Link Artist"]),
        language: "English",
        pageCount: 20,
        foundAt: new Date().toISOString(),
      })
      .run();
    return { ...gallery, title };
  });
  return c.json(finds);
});
app.delete("/api/__test/find-links/:project", (c) => {
  const project = c.req.param("project");
  if (project !== "desktop" && project !== "mobile")
    return c.json({ error: "Unknown fixture" }, 400);
  clearFindLinks(project);
  return c.json({ ok: true });
});
// Better Edition Search fixture: per browser project, two Kavita series in a
// real library folder with real archives. A search for the first finds one
// Better Edition; a search for the second finds nothing; a search for the
// library covers both. Kavita itself is a
// stand-in served here, and the connection points at it only while the
// fixture is set up.
const { invalidateDuplicateLibrary } =
  await import("../../server/src/services/galleryDuplicates.js");
const { buildZip } = await import("../../server/src/downloader/zip.js");
const { scannedChapters } = await import("../../server/test/helpers/kavita.js");
const { setTickedLibraries } =
  await import("../../server/src/services/betterEditionLibraries.js");
const BETTER_EDITIONS_LIBRARY = 91;
const FIXTURE_KAVITA = {
  baseUrl: `${E2E_ORIGIN}/__fixture/kavita`,
  apiKey: "fixture-key",
};
const betterEditionsRoot = path.join(
  process.env.HTOSHO_DATA_DIR,
  "better-editions-library"
);
const betterEditionsFixture = (project: "desktop" | "mobile") => {
  const n = project === "desktop" ? 1 : 2;
  return {
    series: {
      id: 9100 + n,
      name: `Better editions ${project}`,
      ownedTitle: `Lantern Keeper ${project}`,
      artist: `E2E Better Artist ${project}`,
    },
    quietSeries: {
      id: 9110 + n,
      name: `Quiet shelf ${project}`,
      ownedTitle: `Quiet Meadow ${project}`,
      artist: `E2E Quiet Artist ${project}`,
    },
    find: betterEditionGallery(project),
    ehentaiFind: betterEditionEhentaiGallery(project),
  };
};
const betterEditionSeries = new Map(
  (["desktop", "mobile"] as const).flatMap((project) => {
    const { series, quietSeries } = betterEditionsFixture(project);
    return [series, quietSeries].map((entry) => [entry.id, entry] as const);
  })
);
const seriesFolder = (name: string) => path.join(betterEditionsRoot, name);
app.get("/__fixture/kavita/api/Library/libraries", (c) =>
  c.json([
    {
      id: BETTER_EDITIONS_LIBRARY,
      name: "E2E Doujinshi",
      type: 0,
      folders: [betterEditionsRoot],
    },
  ])
);
app.get("/__fixture/kavita/api/Series/:id", (c) => {
  const series = betterEditionSeries.get(Number(c.req.param("id")));
  if (!series) return c.json({ error: "Unknown fixture series" }, 404);
  return c.json({
    id: series.id,
    libraryId: BETTER_EDITIONS_LIBRARY,
    name: series.name,
    folderPath: seriesFolder(series.name),
  });
});
app.get("/__fixture/kavita/api/Search/chapters-by-series", (c) => {
  const series = betterEditionSeries.get(Number(c.req.query("seriesId")));
  return c.json(series ? scannedChapters(seriesFolder(series.name)) : []);
});
const clearBetterEditions = (project: "desktop" | "mobile") => {
  const fixture = betterEditionsFixture(project);
  for (const job of jobQueue.active())
    if (job.type === "find-better-editions") jobQueue.cancel(job.id);
  betterEditionGates.get(project)?.release();
  betterEditionGates.delete(project);
  for (const find of [fixture.find, fixture.ehentaiFind])
    db.delete(schema.betterEditionFinds)
      .where(eq(schema.betterEditionFinds.galleryId, find.galleryId))
      .run();
  // The tab reads the latest search to choose its empty state: leave none behind.
  const searches = db
    .select({ id: schema.jobs.id })
    .from(schema.jobs)
    .where(eq(schema.jobs.type, "find-better-editions"))
    .all();
  for (const { id } of searches) {
    db.delete(schema.jobLogs).where(eq(schema.jobLogs.jobId, id)).run();
    db.delete(schema.jobs).where(eq(schema.jobs.id, id)).run();
  }
  for (const series of [fixture.series, fixture.quietSeries])
    fs.rmSync(seriesFolder(series.name), { recursive: true, force: true });
  // A search over libraries remembers what it searched, and the tab which
  // libraries are ticked: the next scenario starts with neither.
  db.delete(schema.betterEditionSearched).run();
  setKavitaConnection(FIXTURE_KAVITA);
  setTickedLibraries({ libraryIds: [] });
  setKavitaConnection({ baseUrl: "", apiKey: "" });
  invalidateDuplicateLibrary();
};
app.post("/api/__test/better-editions/:project", (c) => {
  const project = c.req.param("project");
  if (project !== "desktop" && project !== "mobile")
    return c.json({ error: "Unknown fixture" }, 400);
  clearBetterEditions(project);
  const fixture = betterEditionsFixture(project);
  for (const series of [fixture.series, fixture.quietSeries]) {
    fs.mkdirSync(seriesFolder(series.name), { recursive: true });
    fs.writeFileSync(
      path.join(seriesFolder(series.name), "volume.cbz"),
      buildZip([
        {
          name: "ComicInfo.xml",
          data: Buffer.from(
            `<ComicInfo><Title>${series.ownedTitle}</Title><Artist>${series.artist}</Artist><LanguageISO>en</LanguageISO></ComicInfo>`
          ),
        },
        ...Array.from({ length: 20 }, (_, index) => ({
          name: `${String(index + 1).padStart(3, "0")}.jpg`,
          data: Buffer.from("image"),
        })),
      ])
    );
  }
  betterEditionGates.set(project, heldGate());
  setKavitaConnection(FIXTURE_KAVITA);
  invalidateDuplicateLibrary();
  return c.json({ ...fixture, libraryId: BETTER_EDITIONS_LIBRARY });
});
// Let the fixture's held Hitomi answer through, so its search can finish.
app.post("/api/__test/better-editions/:project/release", (c) => {
  betterEditionGates.get(c.req.param("project"))?.release();
  return c.json({ ok: true });
});
app.delete("/api/__test/better-editions/:project", (c) => {
  const project = c.req.param("project");
  if (project !== "desktop" && project !== "mobile")
    return c.json({ error: "Unknown fixture" }, 400);
  clearBetterEditions(project);
  return c.json({ ok: true });
});
// Fixture GET routes must precede the application's terminal SPA fallback.
app.route("/", createApp({ webDist }));
const response = await app.request("/api/auth/setup", {
  method: "POST",
  headers: { "content-type": "application/json", [WEB_APP_HEADER]: "1" },
  body: JSON.stringify({
    username: "upgrade-test",
    password: "upgrade-test-password",
  }),
});
if (response.status !== 201)
  throw new Error("Could not create the isolated test account.");
serve({ fetch: app.fetch, hostname: "127.0.0.1", port: E2E_PORT });
