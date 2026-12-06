import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { parseManualProviderUrl } from "../src/match/manualMatch.js";
import { readJson } from "./helpers/json.js";

process.env.HTOSHO_DATA_DIR = mkdtempSync(
  path.join(tmpdir(), "htosho-manual-match-")
);

const { initDb } = await import("../src/db/index.js");
initDb();
const { setKavitaConnection } = await import("../src/services/settings.js");
const { mangaDexProvider } = await import("../src/providers/mangadex.js");
const { api } = await import("../src/routes/api.js");

const originalFetch = globalThis.fetch;
setKavitaConnection({ baseUrl: "http://kavita.test", apiKey: "test-key" });

const decodeProxyUrl = (proxy: string) =>
  Buffer.from(
    new URL(proxy, "http://local").searchParams.get("u") ?? "",
    "base64url"
  ).toString("utf8");

afterEach(() => {
  globalThis.fetch = originalFetch;
  mangaDexProvider.clearCache();
});

describe("parseManualProviderUrl", () => {
  it("extracts provider series ids from supported URLs", () => {
    assert.deepEqual(
      parseManualProviderUrl(
        "https://mangadex.org/title/AB8AB6EC-0B19-444F-8ED3-02AD65D7A834/when-mama-and-papa-aren-t-home"
      ),
      {
        providerId: "mangadex",
        providerSeriesId: "ab8ab6ec-0b19-444f-8ed3-02ad65d7a834",
        type: "MANGA",
      }
    );
    assert.deepEqual(
      parseManualProviderUrl(
        "https://mangadex.org/title/1d2967dd-d157-4cbb-84ed-ea7cf7140d14/yume-de-furarete-hajimaru-yuri?tab=art"
      ),
      {
        providerId: "mangadex",
        providerSeriesId: "1d2967dd-d157-4cbb-84ed-ea7cf7140d14",
        type: "MANGA",
      }
    );
    assert.deepEqual(
      parseManualProviderUrl("https://myanimelist.net/manga/12345/Title"),
      {
        providerId: "myanimelist",
        providerSeriesId: "12345",
        type: "MANGA",
      }
    );
    assert.deepEqual(
      parseManualProviderUrl("https://anilist.co/manga/67890/Title"),
      {
        providerId: "anilist",
        providerSeriesId: "67890",
        type: "MANGA",
      }
    );
  });

  it("rejects unsupported hosts, malformed ids, and non-http URLs", () => {
    assert.equal(
      parseManualProviderUrl(
        "https://example.com/title/ab8ab6ec-0b19-444f-8ed3-02ad65d7a834"
      ),
      null
    );
    assert.equal(
      parseManualProviderUrl("https://mangadex.org/title/not-a-uuid"),
      null
    );
    assert.equal(parseManualProviderUrl("javascript:alert(1)"), null);
    assert.equal(parseManualProviderUrl("not a url"), null);
  });
});

describe("POST /series/:id/manual-match", () => {
  it("returns both candidate and full preview metadata with titleChoices in one provider fetch", async () => {
    const mangaId = "ab8ab6ec-0b19-444f-8ed3-02ad65d7a834";
    let mangaFetches = 0;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/api/Plugin/authenticate")) {
        return new Response(JSON.stringify({ token: "jwt-test" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/Series/12")) {
        return new Response(
          JSON.stringify({
            id: 12,
            libraryId: 1,
            name: "Example Series [Uncensored]",
            localizedName: "",
            originalName: "",
            sortName: "Example Series [Uncensored]",
            pages: 120,
            coverImage: "cover.jpg",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/api/Series/metadata")) {
        return new Response(
          JSON.stringify({
            id: 12,
            seriesId: 12,
            summary: "Existing summary",
            genres: [],
            tags: [{ id: 1, title: "Uncensored" }],
            writers: [],
            coverArtists: [],
            publishers: [],
            pencillers: [],
            imprints: [],
            ageRating: 0,
            releaseYear: 0,
            language: "",
            publicationStatus: 0,
            webLinks: "",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.startsWith(`https://api.mangadex.org/manga/${mangaId}`)) {
        mangaFetches++;
        return new Response(
          JSON.stringify({
            data: {
              id: mangaId,
              type: "manga",
              attributes: {
                title: { en: "Example Series" },
                altTitles: [],
                description: { en: "Provider description" },
                year: 2024,
                status: "ongoing",
                originalLanguage: "ja",
                tags: [],
              },
              relationships: [
                {
                  id: "cov-1",
                  type: "cover_art",
                  attributes: { fileName: "vol1.jpg" },
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.startsWith("https://api.mangadex.org/cover")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "cov-1",
                type: "cover_art",
                attributes: {
                  volume: "1",
                  fileName: "vol1.jpg",
                  locale: "en",
                  updatedAt: "2026-01-01T00:00:00+00:00",
                },
                relationships: [{ id: mangaId, type: "manga" }],
              },
            ],
            total: 1,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await api.request("/series/12/manual-match", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: `https://mangadex.org/title/${mangaId}/example-series`,
      }),
    });
    assert.equal(res.status, 200);
    const body = await readJson(res);
    assert.equal(mangaFetches, 1);
    assert.equal(body.candidate.providerId, "mangadex");
    assert.equal(body.candidate.providerSeriesId, mangaId);
    assert.equal(body.candidate.title, "Example Series");
    assert.equal(
      decodeProxyUrl(body.candidate.coverUrl),
      `https://uploads.mangadex.org/covers/${mangaId}/vol1.jpg.256.jpg`
    );
    assert.equal(body.preview.providerId, "mangadex");
    assert.equal(body.preview.providerSeriesId, mangaId);
    assert.equal(body.preview.summary, "Provider description");
    assert.equal(
      decodeProxyUrl(body.preview.coverUrl),
      `https://uploads.mangadex.org/covers/${mangaId}/vol1.jpg.512.jpg`
    );
    assert.ok(Array.isArray(body.preview.titleChoices.options));
    assert.equal(body.preview.titleChoices.editionLabel, "[Uncensored]");
  });
});
