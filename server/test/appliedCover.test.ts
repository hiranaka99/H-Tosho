import "./helpers/dataDir.js";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

const { initDb, getDb, schema } = await import("../src/db/index.js");
initDb();
const { setKavitaConnection, setProviderSetting } =
  await import("../src/services/settings.js");
const { appliedSeriesCovers } = await import("../src/services/appliedCover.js");
const { api } = await import("../src/routes/api.js");
const originalFetch = globalThis.fetch;

const decodeProxyUrl = (proxy: string) =>
  Buffer.from(
    new URL(proxy, "http://local").searchParams.get("u") ?? "",
    "base64url"
  ).toString("utf8");

const SERIES = 42;
const COVER = "https://covers.example/series.jpg";
setKavitaConnection({ baseUrl: "http://kavita.test", apiKey: "test-key" });

function match(meta: Record<string, unknown> = { coverUrl: COVER }): void {
  getDb()
    .insert(schema.seriesMatches)
    .values({
      kavitaSeriesId: SERIES,
      status: "matched",
      providerId: "anilist",
      providerSeriesId: "1",
      metadataJson: JSON.stringify(meta),
    })
    .run();
}
function history(action: string, details: Record<string, unknown>): void {
  getDb()
    .insert(schema.syncHistory)
    .values({
      kavitaSeriesId: SERIES,
      action,
      detailsJson: JSON.stringify(details),
    })
    .run();
}
let operation = 0;
function coverWrite(origin: string): void {
  const id = `op-${++operation}`;
  getDb()
    .insert(schema.metadataOperations)
    .values({
      id,
      connectionKey: "http://kavita.test",
      seriesId: SERIES,
      origin,
      status: "completed",
      fieldsJson: '["cover"]',
      desiredJson: "{}",
      policyRevision: 0,
      beforeJson: "{}",
      createdAt: new Date().toISOString(),
    })
    .run();
  getDb()
    .insert(schema.metadataSeriesCovers)
    .values({ operationId: id, status: "completed", writeAcknowledged: true })
    .run();
}

const appliedCoverReply = async (): Promise<unknown> =>
  (await api.request(`/series/${SERIES}/applied-cover`)).json();

describe("appliedSeriesCovers", () => {
  beforeEach(() => {
    const db = getDb();
    db.delete(schema.seriesMatches).run();
    db.delete(schema.syncHistory).run();
    db.delete(schema.metadataSeriesCovers).run();
    db.delete(schema.metadataOperations).run();
  });

  it("returns the cover URL recorded by the apply that pushed it", async () => {
    match();
    coverWrite("provider-apply");
    history("matched", {
      coverUpdated: true,
      coverUrl: COVER,
      volumeCoverUrls: ["https://covers.example/v1.jpg"],
    });
    assert.deepEqual(appliedSeriesCovers(SERIES), {
      coverUrl: COVER,
      volumeCoverUrls: ["https://covers.example/v1.jpg"],
    });
    const res = await api.request(`/series/${SERIES}/applied-cover`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      coverUrl: COVER,
      volumeCoverUrls: ["https://covers.example/v1.jpg"],
      matched: { coverUrl: COVER, volumeCoverUrls: null },
    });
  });

  it("finds an applied cover across bounded history pages beyond 10 later non-cover syncs", () => {
    match({ coverUrl: "https://covers.example/newer.jpg" });
    history("matched", {
      coverUpdated: true,
      coverUrl: COVER,
      volumeCoverUrls: ["https://covers.example/v1.jpg"],
    });
    for (let i = 0; i < 15; i++) {
      history("updated", { coverUpdated: false });
    }
    assert.deepEqual(appliedSeriesCovers(SERIES), {
      coverUrl: COVER,
      volumeCoverUrls: ["https://covers.example/v1.jpg"],
    });
  });

  it("falls back to the stored match metadata for history written before URLs were recorded", () => {
    match({
      coverUrl: COVER,
      volumeCovers: [{ number: 1, url: "https://covers.example/v1.jpg" }],
    });
    history("matched", { coverUpdated: true });
    assert.deepEqual(appliedSeriesCovers(SERIES), {
      coverUrl: COVER,
      volumeCoverUrls: ["https://covers.example/v1.jpg"],
    });
  });

  it("does not trust legacy match metadata written by a later apply", () => {
    match({ coverUrl: "https://covers.example/newer.jpg" });
    history("matched", { coverUpdated: true });
    history("updated", { coverUpdated: false });
    assert.equal(appliedSeriesCovers(SERIES), null);
  });

  it("is unknown when no apply pushed a cover", () => {
    match();
    history("matched", { coverUpdated: false });
    assert.equal(appliedSeriesCovers(SERIES), null);
  });

  it("is unknown once a restore has written the cover since", () => {
    match();
    coverWrite("provider-apply");
    history("matched", {
      coverUpdated: true,
      coverUrl: COVER,
      volumeCoverUrls: [],
    });
    coverWrite("metadata-restore");
    assert.equal(appliedSeriesCovers(SERIES), null);
  });

  it("ignores covers applied before an unmatch", () => {
    match();
    history("matched", {
      coverUpdated: true,
      coverUrl: COVER,
      volumeCoverUrls: [],
    });
    history("unmatched", {});
    history("matched", { coverUpdated: false });
    assert.equal(appliedSeriesCovers(SERIES), null);
  });

  it("reports the covers saved with the match once its sync history is gone or says no cover was pushed", async () => {
    match({
      coverUrl: COVER,
      volumeCovers: [{ number: 1, url: "https://covers.example/v1.jpg" }],
    });
    const unpushed = {
      coverUrl: null,
      volumeCoverUrls: null,
      matched: {
        coverUrl: COVER,
        volumeCoverUrls: ["https://covers.example/v1.jpg"],
      },
    };
    assert.deepEqual(await appliedCoverReply(), unpushed);
    history("updated", { coverUpdated: false });
    assert.deepEqual(await appliedCoverReply(), unpushed);
  });

  it("does not report the covers of a match whose apply failed", async () => {
    match();
    getDb().update(schema.seriesMatches).set({ status: "failed" }).run();
    assert.deepEqual(
      await (await api.request(`/series/${SERIES}/applied-cover`)).json(),
      { coverUrl: null, volumeCoverUrls: null, matched: null }
    );
  });

  it("is unknown without a match", async () => {
    history("matched", { coverUpdated: true, coverUrl: COVER });
    assert.equal(appliedSeriesCovers(SERIES), null);
    assert.deepEqual(
      await (await api.request(`/series/${SERIES}/applied-cover`)).json(),
      { coverUrl: null, volumeCoverUrls: null, matched: null }
    );
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("rewrites MangaDex applied covers to the same .512.jpg proxy URL used by previews and batches identify Vol-1 lookups", async () => {
    const mdCover = "https://uploads.mangadex.org/covers/md-id-1/vol1.jpg";
    const mdVol2 = "https://uploads.mangadex.org/covers/md-id-1/vol2.png";
    match({ coverUrl: mdCover });
    coverWrite("provider-apply");
    history("matched", {
      coverUpdated: true,
      coverUrl: mdCover,
      volumeCoverUrls: [mdCover, mdVol2],
    });
    setProviderSetting("mangadex", { enabled: true });
    setProviderSetting("anilist", { enabled: false });
    setProviderSetting("myanimelist", { enabled: false });

    const coverCollectionRequests: string[] = [];
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/Library/libraries"))
        return Response.json([{ id: 1, name: "Manga", type: 0 }]);
      if (url.startsWith("http://kavita.test/api/Series/42")) {
        return Response.json({
          id: SERIES,
          name: "Test Manga",
          libraryId: 1,
        });
      }
      if (url.startsWith("http://kavita.test/api/Series/metadata")) {
        return Response.json({ tags: [] });
      }
      if (url.startsWith("https://api.mangadex.org/manga?")) {
        return Response.json({
          result: "ok",
          response: "collection",
          data: [
            {
              id: "md-id-1",
              attributes: { title: { en: "Test Manga" } },
              relationships: [
                {
                  id: "c1",
                  type: "cover_art",
                  attributes: { fileName: "main1.jpg" },
                },
              ],
            },
            {
              id: "md-id-2",
              attributes: { title: { en: "Test Manga Side" } },
              relationships: [
                {
                  id: "c2",
                  type: "cover_art",
                  attributes: { fileName: "main2.jpg" },
                },
              ],
            },
          ],
        });
      }
      if (url.startsWith("https://api.mangadex.org/manga/md-id-1?")) {
        return Response.json({
          result: "ok",
          response: "entity",
          data: {
            id: "md-id-1",
            attributes: { title: { en: "Test Manga" } },
            relationships: [
              {
                id: "c1",
                type: "cover_art",
                attributes: { fileName: "main1.jpg" },
              },
            ],
          },
        });
      }
      if (url.startsWith("https://api.mangadex.org/cover?")) {
        coverCollectionRequests.push(url);
        return Response.json({
          result: "ok",
          response: "collection",
          data: [
            {
              id: "cv1",
              attributes: { volume: "1", fileName: "vol1.jpg", locale: "en" },
              relationships: [{ id: "md-id-1", type: "manga" }],
            },
            {
              id: "cv2",
              attributes: { volume: "2", fileName: "vol2.png", locale: "en" },
              relationships: [{ id: "md-id-1", type: "manga" }],
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const identifyRes = await api.request(`/series/${SERIES}/identify`);
    assert.equal(identifyRes.status, 200);
    const identifyBody = (await identifyRes.json()) as {
      candidates: Array<{ providerSeriesId: string; coverUrl?: string }>;
    };
    assert.equal(coverCollectionRequests.length, 1);
    const cand1 = identifyBody.candidates.find(
      (c) => c.providerSeriesId === "md-id-1"
    );
    const cand2 = identifyBody.candidates.find(
      (c) => c.providerSeriesId === "md-id-2"
    );
    assert.equal(decodeProxyUrl(cand1?.coverUrl ?? ""), `${mdCover}.256.jpg`);
    assert.equal(
      decodeProxyUrl(cand2?.coverUrl ?? ""),
      "https://uploads.mangadex.org/covers/md-id-2/main2.jpg.256.jpg"
    );

    const [appliedRes, previewRes] = await Promise.all([
      api.request(`/series/${SERIES}/applied-cover`),
      api.request(`/series/${SERIES}/candidates/mangadex/md-id-1`),
    ]);
    assert.equal(appliedRes.status, 200);
    assert.equal(previewRes.status, 200);
    const appliedBody = (await appliedRes.json()) as {
      coverUrl: string;
      volumeCoverUrls: string[];
      matched: { coverUrl: string };
    };
    const previewBody = (await previewRes.json()) as {
      coverUrl: string;
      volumeCovers: Array<{ number: number; url: string }>;
    };
    assert.equal(decodeProxyUrl(appliedBody.coverUrl), `${mdCover}.512.jpg`);
    assert.equal(previewBody.coverUrl, appliedBody.coverUrl);
    assert.equal(previewBody.coverUrl, appliedBody.matched.coverUrl);
    assert.deepEqual(
      previewBody.volumeCovers.map((v) => v.url),
      appliedBody.volumeCoverUrls
    );
  });
});
