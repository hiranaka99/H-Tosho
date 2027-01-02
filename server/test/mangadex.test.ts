import assert from "node:assert/strict";
import { afterEach, describe, it, test } from "node:test";
import {
  mangaDexProvider,
  parseDescriptionTags,
  stripDescriptionTagLines,
} from "../src/providers/mangadex.js";
import {
  SeriesCoverSelection,
  VolumeCoverSelection,
} from "../src/providers/mangadexCovers.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  mangaDexProvider.clearCache();
});

describe("MangaDexProvider cover URLs", () => {
  it("retries an empty long-title search without glue words", async () => {
    const searchQueries: string[] = [];
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.mangadex.org/manga?")) {
        const title = new URL(url).searchParams.get("title") ?? "";
        searchQueries.push(title);
        if (searchQueries.length === 1)
          return Response.json({
            result: "ok",
            response: "collection",
            data: [],
          });
        return Response.json({
          result: "ok",
          response: "collection",
          data: [
            {
              id: "1d2967dd-d157-4cbb-84ed-ea7cf7140d14",
              attributes: {
                title: { "ja-ro": "Yume de Furarete Hajimaru Yuri" },
                altTitles: [
                  {
                    en: "A Yuri Love Story That Begins with Getting Dumped in a Dream",
                  },
                ],
              },
              relationships: [],
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const results = await mangaDexProvider.search(
      "Our Yuri Started with Me Getting Rejected in a Dream"
    );

    assert.deepEqual(searchQueries, [
      "Our Yuri Started with Me Getting Rejected in a Dream",
      "Yuri Started Getting Rejected Dream",
    ]);
    assert.equal(
      results[0]?.providerSeriesId,
      "1d2967dd-d157-4cbb-84ed-ea7cf7140d14"
    );
  });

  it("builds series metadata cover URLs from the resolved fileName without query params", async () => {
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.mangadex.org/manga/manga-1?")) {
        return Response.json({
          result: "ok",
          response: "entity",
          data: {
            id: "manga-1",
            attributes: {
              title: { en: "When Mama and Papa Aren't Home" },
              altTitles: [
                { en: "While Mom and Dad Are Away" },
                { "ja-ro": "Papa to Mama ga Inai Aida ni..." },
                { ja: "パパとママがいない間に…" },
              ],
              year: 2020,
              status: "completed",
              originalLanguage: "ja",
            },
            relationships: [
              {
                id: "cover-uuid-1",
                type: "cover_art",
                attributes: { fileName: "file-one.jpg" },
              },
              {
                id: "user-1",
                type: "author",
                attributes: { name: "Author One" },
              },
            ],
          },
        });
      }
      if (url.startsWith("https://api.mangadex.org/cover?")) {
        return Response.json({
          result: "ok",
          response: "collection",
          data: [],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const meta = await mangaDexProvider.getSeriesMetadata("manga-1");

    assert.equal(
      meta.coverUrl,
      "https://uploads.mangadex.org/covers/manga-1/file-one.jpg"
    );
    assert.deepEqual(meta.artists, ["Author One"]);
    assert.deepEqual(meta.titleOptions, [
      "When Mama and Papa Aren't Home",
      "While Mom and Dad Are Away",
      "Papa to Mama ga Inai Aida ni...",
      "パパとママがいない間に…",
    ]);
  });

  it("uses the Volume 1 cover as the series cover, not the main one", async () => {
    const coverRequests: string[] = [];
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.mangadex.org/manga/manga-1?"))
        return Response.json({
          result: "ok",
          response: "entity",
          data: {
            id: "manga-1",
            attributes: { title: { en: "Series One" }, status: "ongoing" },
            relationships: [{ id: "cover-uuid-1", type: "cover_art" }],
          },
        });
      if (url.startsWith("https://api.mangadex.org/cover?")) {
        coverRequests.push(url);
        return Response.json({
          result: "ok",
          response: "collection",
          data: [
            {
              id: "c0",
              attributes: { volume: null, fileName: "main.jpg", locale: "ja" },
            },
            {
              id: "c1",
              attributes: { volume: "1", fileName: "vol1.jpg", locale: "en" },
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const meta = await mangaDexProvider.getSeriesMetadata("manga-1");

    const url = "https://uploads.mangadex.org/covers/manga-1/vol1.jpg";
    assert.deepEqual(meta.volumeCovers, [{ number: 1, url }]);
    assert.equal(meta.coverUrl, url);
    assert.deepEqual(coverRequests, [
      "https://api.mangadex.org/cover?manga%5B%5D=manga-1&limit=100&offset=0&order%5Bvolume%5D=asc",
    ]);
  });

  it("keeps series metadata when the cover collection fails", async () => {
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.mangadex.org/manga/manga-1?")) {
        return Response.json({
          result: "ok",
          response: "entity",
          data: {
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
                attributes: { fileName: "file-one.jpg" },
              },
            ],
          },
        });
      }
      if (url.startsWith("https://api.mangadex.org/cover?")) {
        return new Response("boom", { status: 500 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const meta = await mangaDexProvider.getSeriesMetadata("manga-1");

    assert.equal(meta.title, "Series One");
    assert.equal(
      meta.coverUrl,
      "https://uploads.mangadex.org/covers/manga-1/file-one.jpg"
    );
    assert.equal(meta.volumeCovers, undefined);
  });

  it("preferredSeriesCoverUrls batches uncached manga IDs, picks the same preferred cover, and caches negative misses", async () => {
    const requests: string[] = [];
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.mangadex.org/cover?")) {
        requests.push(url);
        return Response.json({
          result: "ok",
          response: "collection",
          data: [
            {
              id: "b1-ja",
              attributes: {
                volume: "1",
                fileName: "batch-a-ja.jpg",
                locale: "ja",
                updatedAt: "2025-01-01T00:00:00+00:00",
              },
              relationships: [{ id: "batch-manga-a", type: "manga" }],
            },
            {
              id: "b1-en",
              attributes: {
                volume: "1",
                fileName: "batch-a-en.jpg",
                locale: "en",
                updatedAt: "2024-01-01T00:00:00+00:00",
              },
              relationships: [{ id: "batch-manga-a", type: "manga" }],
            },
            {
              id: "b2-vol2",
              attributes: {
                volume: "2",
                fileName: "batch-b-vol2.jpg",
                locale: "en",
                updatedAt: "2024-01-01T00:00:00+00:00",
              },
              relationships: [{ id: "batch-manga-b", type: "manga" }],
            },
            {
              id: "b3-en-old",
              attributes: {
                volume: "1",
                fileName: "batch-c-old.jpg",
                locale: "en",
                updatedAt: "2023-01-01T00:00:00+00:00",
              },
              relationships: [{ id: "batch-manga-c", type: "manga" }],
            },
            {
              id: "b3-en-new",
              attributes: {
                volume: "1",
                fileName: "batch-c-new.jpg",
                locale: "en",
                updatedAt: "2024-06-01T00:00:00+00:00",
              },
              relationships: [{ id: "batch-manga-c", type: "manga" }],
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const first = await mangaDexProvider.preferredSeriesCoverUrls([
      "batch-manga-a",
      "batch-manga-b",
      "batch-manga-c",
      "batch-manga-a",
    ]);

    assert.equal(requests.length, 1);
    const params = new URL(requests[0]).searchParams;
    assert.deepEqual(params.getAll("manga[]").toSorted(), [
      "batch-manga-a",
      "batch-manga-b",
      "batch-manga-c",
    ]);
    assert.equal(
      first.get("batch-manga-a"),
      "https://uploads.mangadex.org/covers/batch-manga-a/batch-a-en.jpg"
    );
    assert.equal(first.get("batch-manga-b"), undefined);
    assert.equal(
      first.get("batch-manga-c"),
      "https://uploads.mangadex.org/covers/batch-manga-c/batch-c-new.jpg"
    );

    // Repeat lookup hits both positive and negative (null) cache entries with zero upstream fetches.
    const second = await mangaDexProvider.preferredSeriesCoverUrls([
      "batch-manga-a",
      "batch-manga-b",
      "batch-manga-c",
    ]);
    assert.equal(requests.length, 1);
    assert.equal(second.get("batch-manga-a"), first.get("batch-manga-a"));
    assert.equal(second.get("batch-manga-b"), undefined);
    assert.equal(second.get("batch-manga-c"), first.get("batch-manga-c"));
  });

  it("Identify and full metadata keep the same first Volume 1 winner across pages", async () => {
    const mangaId = "paged-covers";
    const cover = (id: string, locale: string) => ({
      id,
      attributes: {
        volume: "1",
        fileName: `${id}.jpg`,
        locale,
        updatedAt: "2025-01-01",
      },
      relationships: [{ type: "manga", id: mangaId }],
    });
    const offsets: (string | null)[] = [];
    globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === `/manga/${mangaId}`)
        return Response.json({
          data: { id: mangaId, attributes: { title: { en: "Paged covers" } } },
        });
      if (url.pathname !== "/cover")
        throw new Error(`Unexpected fetch: ${url.href}`);
      const offset = url.searchParams.get("offset");
      offsets.push(offset);
      const data =
        offset === "0"
          ? [
              ...Array.from({ length: 99 }, (_, i) => cover(`ja-${i}`, "ja")),
              cover("first-en", "en"),
            ]
          : [cover("tied-en", "en")];
      return Response.json({ response: "collection", data });
    };

    const preview = await mangaDexProvider.preferredSeriesCoverUrls([
      mangaId,
      "no-cover",
    ]);
    assert.deepEqual(offsets, ["0", "100"]);
    offsets.length = 0;
    const metadata = await mangaDexProvider.getSeriesMetadata(mangaId);
    assert.deepEqual(offsets, ["0", "100"]);
    const expected =
      "https://uploads.mangadex.org/covers/paged-covers/first-en.jpg";
    assert.equal(preview.get(mangaId), expected);
    assert.equal(preview.get("no-cover"), undefined);
    assert.equal(metadata.coverUrl, expected);
    assert.deepEqual(metadata.volumeCovers, [{ number: 1, url: expected }]);
  });

  it("preferredSeriesCoverUrls does not cache transient errors so retries can succeed", async () => {
    let attempts = 0;
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.mangadex.org/cover?")) {
        attempts++;
        if (attempts === 1) return new Response("boom", { status: 500 });
        return Response.json({
          result: "ok",
          response: "collection",
          data: [
            {
              id: "retry-1",
              attributes: {
                volume: "1",
                fileName: "recovered.jpg",
                locale: "en",
                updatedAt: "2024-01-01T00:00:00+00:00",
              },
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const failed = await mangaDexProvider.preferredSeriesCoverUrls([
      "batch-manga-retry",
    ]);
    assert.equal(failed.get("batch-manga-retry"), undefined);
    const recovered = await mangaDexProvider.preferredSeriesCoverUrls([
      "batch-manga-retry",
    ]);
    assert.equal(attempts, 2);
    assert.equal(
      recovered.get("batch-manga-retry"),
      "https://uploads.mangadex.org/covers/batch-manga-retry/recovered.jpg"
    );
  });
});

describe("parseDescriptionTags", () => {
  it("extracts markdown-table tag rows (captured Aizome description)", () => {
    const desc = [
      "1. Sleep Learning",
      "2. All for Love",
      "",
      "| Namespace | Tags |",
      "|:-|:-",
      "|MALE| glasses, harem, schoolboy uniform, sleeping, virginity",
      "|FEMALE| ahegao, big breasts, blowjob, cunnilingus",
      "|MIXED| group, incest, mmf threesome",
      "|OTHER| tankoubon",
    ].join("\n");
    assert.deepEqual(parseDescriptionTags(desc), [
      "glasses",
      "harem",
      "schoolboy uniform",
      "sleeping",
      "virginity",
      "ahegao",
      "big breasts",
      "blowjob",
      "cunnilingus",
      "group",
      "incest",
      "mmf threesome",
      "tankoubon",
    ]);
  });

  it("extracts bold-label tag lines (captured KonoSuba parody description)", () => {
    const desc = [
      "Instead of Kuzuma, we got a big ol'bald guy who got isekai and chose the power of Hypnosis\\",
      "With it, he makes Megumin his \u25efna\u25efle",
      "",
      "**TAGS**",
      "**PARODY** kono subarashii sekai ni syukufuku o",
      "**CHARACTER** aqua, megumin",
      "**MALE** bald, big penis, muscle",
      "**FEMALE** asphyxiation, bandages, bikini",
      "**MIXED** ffm threesome, group",
      "**OTHER** multi-work series",
    ].join("\n");
    assert.deepEqual(parseDescriptionTags(desc), [
      "kono subarashii sekai ni syukufuku o",
      "aqua",
      "megumin",
      "bald",
      "big penis",
      "muscle",
      "asphyxiation",
      "bandages",
      "bikini",
      "ffm threesome",
      "group",
      "multi-work series",
    ]);
  });

  it("handles the hybrid table-header + bold-rows format with stray pipes", () => {
    const desc = [
      "| NAMESPACE | TAGS |",
      "| :- | :- |",
      "**MALE** | shotacon",
      "**FEMALE** | anal, cheating",
    ].join("\n");
    assert.deepEqual(parseDescriptionTags(desc), [
      "shotacon",
      "anal",
      "cheating",
    ]);
  });

  it("extracts plain Tags: lines case-insensitively", () => {
    assert.deepEqual(
      parseDescriptionTags(
        "Oolong did what every 90's kid wanted to do.\nTags: Mind break, Mind control, Rape."
      ),
      ["Mind break", "Mind control", "Rape"]
    );
    assert.deepEqual(parseDescriptionTags("tags: bunny girl, cheating"), [
      "bunny girl",
      "cheating",
    ]);
  });

  it("dedupes case-insensitively across formats and keeps first spelling", () => {
    const desc = "|MALE| glasses, harem\n**FEMALE** Glasses, Harem, bikini";
    assert.deepEqual(parseDescriptionTags(desc), [
      "glasses",
      "harem",
      "bikini",
    ]);
  });

  it("ignores prose, unknown namespaces, and header-only lines", () => {
    const desc = [
      "The tags on this volume are wrong.",
      "A story about a witch and her friends. **Note:** not a tag line.",
      "|MALE|", // no value
      "**TAGS**", // header, no value
      "| NAMESPACE | TAGS |",
    ].join("\n");
    assert.deepEqual(parseDescriptionTags(desc), []);
  });

  it("caps the result at 60 tags and accepts null/empty input", () => {
    const many = Array.from({ length: 70 }, (_, i) => `tag${i}`).join(", ");
    assert.equal(parseDescriptionTags(`|MALE| ${many}`).length, 60);
    assert.deepEqual(parseDescriptionTags(null), []);
    assert.deepEqual(parseDescriptionTags(undefined), []);
    assert.deepEqual(parseDescriptionTags(""), []);
  });

  it("extracts table rows with decorated namespace cells (captured Imouto description shape)", () => {
    const desc = [
      "1. Instead of her boyfriend...",
      "2. Since you asked for a video...",
      "",
      "| Namespace | Tags |",
      "| :- | :- |",
      "|-**MALE**: | bondage, cheating, mouth mask, orgasm denial, sole male",
      "|-**FEMALE**: | ahegao, anal, big breasts, blowjob, cheating, cunnilingus",
      "|-**MIXED** : | ffm threesome, group, incest",
      "|-**OTHER**: | story arc, tankoubon",
    ].join("\n");
    assert.deepEqual(parseDescriptionTags(desc), [
      "bondage",
      "cheating",
      "mouth mask",
      "orgasm denial",
      "sole male",
      "ahegao",
      "anal",
      "big breasts",
      "blowjob",
      "cunnilingus",
      "ffm threesome",
      "group",
      "incest",
      "story arc",
      "tankoubon",
    ]);
  });

  it("extracts bold-label lines with a trailing colon and ignores decorated unknown namespaces", () => {
    assert.deepEqual(parseDescriptionTags("**FEMALE**: ahegao, anal"), [
      "ahegao",
      "anal",
    ]);
    assert.deepEqual(parseDescriptionTags("|-**NOTE**: | hello, world"), []);
  });
});

describe("stripDescriptionTagLines", () => {
  it("removes markdown-table tag blocks including header and separator rows (captured Aizome shape)", () => {
    const desc = [
      "1. Sleep Learning",
      "2. All for Love",
      "",
      "| Namespace | Tags |",
      "|:-|:-",
      "|MALE| glasses, harem",
      "|FEMALE| ahegao, big breasts",
      "|OTHER| tankoubon",
    ].join("\n");
    assert.equal(
      stripDescriptionTagLines(desc),
      "1. Sleep Learning\n2. All for Love"
    );
  });

  it("removes bold-label tag blocks including the bare TAGS header (captured KonoSuba parody shape)", () => {
    const desc = [
      "Instead of Kuzuma, we got a big ol'bald guy who got isekai.",
      "",
      "**TAGS**",
      "**PARODY** kono subarashii sekai ni syukufuku o",
      "**CHARACTER** aqua, megumin",
      "**MALE** bald, muscle",
    ].join("\n");
    assert.equal(
      stripDescriptionTagLines(desc),
      "Instead of Kuzuma, we got a big ol'bald guy who got isekai."
    );
  });

  it('removes standalone Tags: lines; returns "" when only tags remain, undefined when nothing matches', () => {
    assert.equal(
      stripDescriptionTagLines("A story.\nTags: Cheating, Milf"),
      "A story."
    );
    assert.equal(stripDescriptionTagLines("Tags: Cheating, Milf"), "");
    assert.equal(
      stripDescriptionTagLines("Just a plain description."),
      undefined
    );
    assert.equal(stripDescriptionTagLines(null), undefined);
  });

  it("keeps pipe tables and bold runs that contain no known namespace", () => {
    const desc = [
      "| Vol | Title |",
      "|:-|:-|",
      "|1| First |",
      "",
      "**Note:** not a tag block.",
    ].join("\n");
    assert.equal(stripDescriptionTagLines(desc), undefined);
  });
});

describe("MangaDexProvider description tag merging", () => {
  it("appends parsed description tags after structured tags, deduped case-insensitively", async () => {
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.mangadex.org/manga/manga-1?")) {
        return Response.json({
          result: "ok",
          response: "entity",
          data: {
            id: "manga-1",
            attributes: {
              title: { en: "Series One" },
              status: "completed",
              originalLanguage: "ja",
              tags: [
                {
                  id: "t1",
                  attributes: { name: { en: "Loli" }, group: "theme" },
                },
                {
                  id: "t2",
                  attributes: { name: { en: "Incest" }, group: "genre" },
                },
              ],
              description: {
                en: [
                  "A doujinshi about school life.",
                  "",
                  "| Namespace | Tags |",
                  "|:-|:-",
                  "|MALE| glasses, harem",
                  "|MIXED| group, incest, mmf threesome",
                  "|OTHER| tankoubon",
                ].join("\n"),
              },
            },
            relationships: [],
          },
        });
      }
      if (url.startsWith("https://api.mangadex.org/cover?")) {
        return Response.json({
          result: "ok",
          response: "collection",
          data: [],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const meta = await mangaDexProvider.getSeriesMetadata("manga-1");

    // Structured tags keep their position and canonical spelling; 'incest'
    // from the table is deduped against structured 'Incest'.
    assert.deepEqual(meta.tags, [
      "Loli",
      "Incest",
      "glasses",
      "harem",
      "group",
      "mmf threesome",
      "tankoubon",
    ]);
    // Only the structured tag classified as a genre by MangaDex lands in genres;
    // themes and description-extracted tags stay in tags only.
    assert.deepEqual(meta.genres, ["Incest"]);
    // The tag table is stripped from the summary; prose survives.
    assert.equal(meta.summary, "A doujinshi about school life.");
  });

  it("yields an empty summary (not undefined) when the description is tag blocks only", async () => {
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.mangadex.org/manga/manga-1?")) {
        return Response.json({
          result: "ok",
          response: "entity",
          data: {
            id: "manga-1",
            attributes: {
              title: { en: "Series One" },
              status: "completed",
              originalLanguage: "ja",
              tags: [
                {
                  id: "t1",
                  attributes: { name: { en: "Loli" }, group: "theme" },
                },
              ],
              description: {
                en: [
                  "| Namespace | Tags |",
                  "|:-|:-",
                  "|MALE| glasses, harem",
                  "|OTHER| tankoubon",
                ].join("\n"),
              },
            },
            relationships: [],
          },
        });
      }
      if (url.startsWith("https://api.mangadex.org/cover?")) {
        return Response.json({
          result: "ok",
          response: "collection",
          data: [],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const meta = await mangaDexProvider.getSeriesMetadata("manga-1");

    // No prose survives the strip — an empty summary (not undefined) so sync
    // clears any stale tag table already in Kavita.
    assert.equal(meta.summary, "");
    assert.deepEqual(meta.tags, ["Loli", "glasses", "harem", "tankoubon"]);
  });
});

describe("MangaDexProvider inlined cover_art", () => {
  it("uses cover_art fileNames from search and detail relationships without /cover round-trips", async () => {
    const urls: string[] = [];
    globalThis.fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.startsWith("https://api.mangadex.org/manga?")) {
        return Response.json({
          result: "ok",
          data: [
            {
              id: "manga-9",
              attributes: { title: { en: "Inline" } },
              relationships: [
                {
                  id: "cover-9",
                  type: "cover_art",
                  attributes: { fileName: "inline.jpg" },
                },
              ],
            },
            {
              id: "manga-10",
              attributes: { title: { en: "No Cover" } },
              relationships: [],
            },
          ],
        });
      }
      if (url.startsWith("https://api.mangadex.org/manga/manga-9?")) {
        return Response.json({
          result: "ok",
          data: {
            id: "manga-9",
            attributes: { title: { en: "Inline" } },
            relationships: [
              {
                id: "cover-9",
                type: "cover_art",
                attributes: { fileName: "inline.jpg" },
              },
            ],
          },
        });
      }
      if (
        url.startsWith(
          "https://api.mangadex.org/cover?manga%5B%5D=manga-9&limit=100&offset="
        )
      ) {
        return Response.json({ result: "ok", data: [] }); // volume covers only
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };
    const [result, noCover] = await mangaDexProvider.search("inline");
    assert.equal(
      result.coverUrl,
      "https://uploads.mangadex.org/covers/manga-9/inline.jpg"
    );
    assert.equal(noCover.coverUrl, undefined);
    const searchParams = new URL(urls[0]).searchParams;
    assert.ok(searchParams.getAll("includes[]").includes("cover_art"));
    // MangaDex hides pornographic titles from search unless every rating is
    // requested, so such series could never be identified.
    assert.deepEqual(searchParams.getAll("contentRating[]"), [
      "safe",
      "suggestive",
      "erotica",
      "pornographic",
    ]);
    const meta = await mangaDexProvider.getSeriesMetadata("manga-9");
    assert.equal(
      meta.coverUrl,
      "https://uploads.mangadex.org/covers/manga-9/inline.jpg"
    );
    const detail = urls.find((url) =>
      url.startsWith("https://api.mangadex.org/manga/manga-9?")
    )!;
    assert.ok(
      new URL(detail).searchParams.getAll("includes[]").includes("cover_art")
    );
    assert.ok(
      !urls.some((url) => url.startsWith("https://api.mangadex.org/cover/")),
      "no per-id cover lookup"
    );
  });

  it("honors an aborted signal", async () => {
    globalThis.fetch = async () => {
      throw new Error("fetch must not run");
    };
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      mangaDexProvider.search("anything", undefined, controller.signal)
    );
  });
});

describe("MangaDexProvider lookup caching", () => {
  it("answers repeated searches and metadata from memory, unless told to bypass it", async () => {
    const calls: string[] = [];
    globalThis.fetch = async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname !== "/cover") calls.push(pathname);
      const entry = {
        id: "cache-md-1",
        attributes: { title: { en: `Title v${calls.length}` } },
        relationships: [],
      };
      return Response.json(
        pathname === "/manga/cache-md-1"
          ? { result: "ok", response: "entity", data: entry }
          : {
              result: "ok",
              response: "collection",
              data: pathname === "/manga" ? [entry] : [],
            }
      );
    };

    await mangaDexProvider.search("Cached Query");
    await mangaDexProvider.search("Cached Query");
    await mangaDexProvider.getSeriesMetadata("cache-md-1");
    const cached = await mangaDexProvider.getSeriesMetadata("cache-md-1");
    assert.equal(cached.title, "Title v2");
    assert.deepEqual(calls, ["/manga", "/manga/cache-md-1"]);

    const bypassCache = { bypassCache: true };
    await mangaDexProvider.getSeriesMetadata(
      "cache-md-1",
      undefined,
      bypassCache
    );
    const refreshed = await mangaDexProvider.getSeriesMetadata("cache-md-1");
    assert.equal(refreshed.title, "Title v3");
    assert.equal(calls.length, 3);
  });
});

const metadataLanguages = async (id: string) =>
  (await mangaDexProvider.getSeriesMetadata(id)).titlesByLanguage;
async function metadataTitles(id: string) {
  const meta = await mangaDexProvider.getSeriesMetadata(id);
  return [meta.title, meta.titleOptions];
}

describe("MangaDex titles in the work's own language", () => {
  const entries = [
    // Only a romanized Chinese title: there is no English one to fall back on.
    {
      id: "only-zh-ro",
      attributes: {
        title: { "zh-ro": "Amber Mailroom" },
        altTitles: [],
        originalLanguage: "zh",
      },
      relationships: [],
    },
    // English is still shown first; the main title and the native one are choices.
    {
      id: "korean",
      attributes: {
        title: { "ko-ro": "Dalgil Ucheguk" },
        altTitles: [
          { en: "Moontrail Post Office" },
          { ko: "달길 우체국" },
          { ja: "月路郵便局" },
          { "ja-ro": "Tsukiji Yuubinkyoku" },
          { "pt-br": "Correio Lunar" },
        ],
        originalLanguage: "ko",
      },
      relationships: [],
    },
    // A translation into another language is not a title of the work.
    {
      id: "hong-kong",
      attributes: {
        title: { en: "Yun Deng Zhan" },
        altTitles: [
          { "zh-hk": "雲燈站" },
          { zh: "云灯站" },
          { fr: "Gare des lanternes" },
        ],
        originalLanguage: "zh-hk",
      },
      relationships: [],
    },
  ];
  const stub = () => {
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.mangadex.org/cover"))
        return Response.json({
          result: "ok",
          response: "collection",
          data: [],
        });
      if (url.startsWith("https://api.mangadex.org/manga?"))
        return Response.json({
          result: "ok",
          response: "collection",
          data: entries,
        });
      const id = new URL(url).pathname.split("/").at(-1);
      return Response.json({
        result: "ok",
        response: "entity",
        data: entries.find((entry) => entry.id === id),
      });
    };
  };

  it("search results carry the main title and the native one", async () => {
    stub();
    const results = await mangaDexProvider.search("anything");
    assert.deepEqual(
      results.map((result) => [result.title, result.altTitles]),
      [
        ["Amber Mailroom", undefined],
        ["Moontrail Post Office", ["Dalgil Ucheguk", "달길 우체국"]],
        ["Yun Deng Zhan", ["雲燈站", "云灯站"]],
      ]
    );
  });

  it("series metadata reports the language of each main title", async () => {
    stub();
    assert.deepEqual(await metadataLanguages("only-zh-ro"), {
      romaji: "Amber Mailroom",
    });
    // The Japanese alternatives are translations of a Korean work.
    assert.deepEqual(await metadataLanguages("korean"), {
      english: "Moontrail Post Office",
      romaji: "Dalgil Ucheguk",
      native: "달길 우체국",
    });
    // The regional native title is the work's own, not the simplified one.
    assert.deepEqual(await metadataLanguages("hong-kong"), {
      english: "Yun Deng Zhan",
      native: "雲燈站",
    });
  });

  it("series metadata offers them as title choices", async () => {
    stub();
    assert.deepEqual(await metadataTitles("only-zh-ro"), [
      "Amber Mailroom",
      ["Amber Mailroom"],
    ]);
    // As with a `ja-ro` main title, the main title leads the choices.
    assert.deepEqual(await metadataTitles("korean"), [
      "Moontrail Post Office",
      ["Dalgil Ucheguk", "Moontrail Post Office", "달길 우체국"],
    ]);
    assert.deepEqual(await metadataTitles("hong-kong"), [
      "Yun Deng Zhan",
      ["Yun Deng Zhan", "雲燈站", "云灯站"],
    ]);
  });
});

const tag = (name: string) => ({
  attributes: { name: { en: name }, group: "format" },
});

describe("MangaDexProvider kinds of entry", () => {
  it("recognises one-shots and coloured editions by their tags", async () => {
    const tags = [
      [tag("Oneshot")],
      [tag("Official Colored")],
      [tag("Fan Colored"), tag("Action")],
      [tag("Full Color")],
      undefined,
    ];
    globalThis.fetch = async (input) =>
      String(input).startsWith("https://api.mangadex.org/manga?")
        ? Response.json({
            data: tags.map((entry, i) => ({
              id: `manga-${i}`,
              attributes: { title: { en: "Tagged" }, tags: entry },
              relationships: [],
            })),
          })
        : Response.json({ data: [] });
    assert.deepEqual(
      (await mangaDexProvider.search("tagged")).map((r) => [
        r.oneShot,
        r.colored,
      ]),
      [
        [true, false],
        [false, true],
        [false, true],
        [false, false],
        [false, false],
      ]
    );
  });
});

describe("MangaDexProvider links to other Metadata Providers", () => {
  it("reads AniList and MyAnimeList ids and tolerates entries without usable links", async () => {
    const links = [
      { al: "7", mal: "1", mu: "abc", raw: "https://publisher.example/7" },
      { al: "not-an-id", mal: "2" },
      { mu: "abc" },
      [],
      null,
      undefined,
    ];
    globalThis.fetch = async (input) =>
      String(input).startsWith("https://api.mangadex.org/manga?")
        ? Response.json({
            data: links.map((entry, i) => ({
              id: `manga-${i}`,
              attributes: { title: { en: "Linked" }, links: entry },
              relationships: [],
            })),
          })
        : Response.json({ data: [] });
    assert.deepEqual(
      (await mangaDexProvider.search("linked")).map((r) => r.sameWork),
      [
        { anilist: "7", myanimelist: "1" },
        { myanimelist: "2" },
        undefined,
        undefined,
        undefined,
        undefined,
      ]
    );
  });
});

function volumeCover(
  volume: number,
  locale: string,
  updatedAt: string,
  fileName: string
) {
  return {
    id: fileName,
    attributes: { volume, locale, updatedAt, fileName },
  };
}

describe("MangaDex cover selection", () => {
  test("volume covers ignore incomplete rows and invalid volumes but keep positive fractions", () => {
    const covers = new VolumeCoverSelection();
    covers.addPage([
      { id: "missing" },
      { id: "no-volume", attributes: { fileName: "main.jpg" } },
      { id: "no-file", attributes: { volume: 1 } },
      { id: "empty-file", attributes: { volume: 2, fileName: "" } },
      ...[null, "", 0, -1, "extra", "Infinity"].map((volume) => ({
        id: String(volume),
        attributes: { volume, fileName: "invalid.jpg" },
      })),
      { id: "extra", attributes: { volume: "1.5", fileName: "extra.jpg" } },
    ]);
    assert.deepEqual(covers.files(), [{ number: 1.5, fileName: "extra.jpg" }]);
  });

  test("language outranks date across pages, and the first exact tie wins", () => {
    const covers = new VolumeCoverSelection();
    covers.addPage([
      volumeCover(3, "de", "2024", "older.jpg"),
      volumeCover(2, "JA", "2024", "japanese.jpg"),
      volumeCover(1, "ja", "2025", "newer-ja.jpg"),
      volumeCover(1, "EN", "2022", "first-en.jpg"),
    ]);
    covers.addPage([
      volumeCover(1, "en", "2022", "another-en.jpg"),
      volumeCover(2, "fr", "2025", "newer-fr.jpg"),
      volumeCover(3, "es", "2025", "newer.jpg"),
    ]);
    assert.deepEqual(covers.files(), [
      { number: 1, fileName: "first-en.jpg" },
      { number: 2, fileName: "japanese.jpg" },
      { number: 3, fileName: "newer.jpg" },
    ]);
  });

  test("batched previews rank Volume 1 separately per manga and report later volumes for paging", () => {
    const covers = new SeriesCoverSelection(["a", "b"]);
    const a = [{ type: "manga", id: "a" }];
    const b = [{ type: "manga", id: "b" }];
    const first = covers.addPage([
      { ...volumeCover(1, "ja", "2024", "a-ja.jpg"), relationships: a },
      { ...volumeCover(1, "ja", "2024", "b-ja.jpg"), relationships: b },
      volumeCover(1, "en", "2026", "unattributed.jpg"),
      { id: "no-file", attributes: { volume: 5 } },
    ]);
    assert.equal(first, 1);
    const second = covers.addPage([
      { ...volumeCover(1, "en", "2023", "a-en.jpg"), relationships: a },
      { ...volumeCover(2, "en", "2025", "b-vol2.jpg"), relationships: b },
    ]);
    assert.equal(second, 2);
    assert.equal(covers.fileName("a"), "a-en.jpg");
    assert.equal(covers.fileName("b"), "b-ja.jpg");
  });
});

describe("MangaDexProvider batch metadata", () => {
  test("MangaDexProvider.getSeriesMetadataBatch requests all content ratings and honors skipVolumeCovers", async () => {
    const originalGet = (
      mangaDexProvider as unknown as {
        get: (path: string, init?: RequestInit) => Promise<unknown>;
      }
    ).get;
    const requestedPaths: string[] = [];
    (
      mangaDexProvider as unknown as {
        get: (path: string, init?: RequestInit) => Promise<unknown>;
      }
    ).get = async (reqPath: string) => {
      requestedPaths.push(reqPath);
      if (reqPath.startsWith("/manga?")) {
        return {
          data: [
            {
              id: "md-1",
              attributes: {
                title: { en: "First Title" },
                altTitles: [],
                description: { en: "Body text" },
                tags: [
                  { attributes: { name: { en: "Drama" }, group: "genre" } },
                ],
                status: "ongoing",
                originalLanguage: "ja",
              },
              relationships: [
                {
                  id: "c1",
                  type: "cover_art",
                  attributes: { fileName: "main1.jpg" },
                },
              ],
            },
            {
              id: "md-2",
              attributes: {
                title: { en: "Second Title" },
                altTitles: [],
                description: { en: "Protected cover series" },
                tags: [],
                status: "completed",
                originalLanguage: "en",
              },
              relationships: [
                {
                  id: "c2",
                  type: "cover_art",
                  attributes: { fileName: "main2.jpg" },
                },
              ],
            },
          ],
        };
      }
      if (reqPath.startsWith("/cover?manga%5B%5D=md-1")) {
        return {
          response: "collection",
          data: [
            {
              id: "v1",
              attributes: { volume: "1", fileName: "vol1.jpg", locale: "en" },
            },
          ],
        };
      }
      throw new Error(`Unexpected MangaDex path: ${reqPath}`);
    };

    try {
      const result = await mangaDexProvider.getSeriesMetadataBatch(
        ["md-1", "md-2"],
        undefined,
        {
          skipVolumeCovers: new Set(["md-2"]),
        }
      );
      assert.equal(result.size, 2);
      assert.equal(
        result.get("md-1")?.coverUrl,
        "https://uploads.mangadex.org/covers/md-1/vol1.jpg"
      );
      assert.equal(
        result.get("md-2")?.coverUrl,
        "https://uploads.mangadex.org/covers/md-2/main2.jpg"
      );
      const mangaReq = requestedPaths.find((p) => p.startsWith("/manga?"))!;
      for (const rating of ["safe", "suggestive", "erotica", "pornographic"]) {
        assert.ok(
          mangaReq.includes(`contentRating%5B%5D=${rating}`),
          `missing contentRating ${rating}`
        );
      }
      assert.equal(
        requestedPaths.some(
          (p) => p.includes("md-2") && p.startsWith("/cover?")
        ),
        false
      );
    } finally {
      (
        mangaDexProvider as unknown as {
          get: (path: string, init?: RequestInit) => Promise<unknown>;
        }
      ).get = originalGet;
    }
  });
});
