import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { myAnimeListProvider } from "../src/providers/myanimelist.js";
import { autoMatch } from "../src/match/autoMatcher.js";

const originalFetch = globalThis.fetch;
beforeEach(() =>
  myAnimeListProvider.setCredentials({ clientId: "fixture-client-id" })
);
afterEach(() => {
  globalThis.fetch = originalFetch;
  myAnimeListProvider.clearCache();
});

test("MAL normalizes search whitespace and preserves valid keywords and result metadata", async () => {
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.myanimelist.net");
    assert.equal(url.pathname, "/v2/manga");
    assert.equal(url.searchParams.get("q"), "Sample Title");
    assert.equal(url.searchParams.get("limit"), "20");
    assert.equal(url.searchParams.get("nsfw"), "true");
    assert.ok(url.searchParams.get("fields")?.includes("alternative_titles"));
    assert.equal(
      new Headers(init?.headers).get("X-MAL-CLIENT-ID"),
      "fixture-client-id"
    );
    assert.equal(new Headers(init?.headers).has("Authorization"), false);
    return Response.json({
      data: [
        {
          node: {
            id: 12,
            title: "Sample Title",
            type: "manga",
            main_picture: { large: "https://example.test/cover.jpg" },
          },
        },
      ],
    });
  };
  const results = await myAnimeListProvider.search("  Sample\n\t Title  ");
  assert.equal(results[0].providerSeriesId, "12");
  assert.equal(results[0].title, "Sample Title");
  assert.equal(results[0].coverUrl, "https://example.test/cover.jpg");
});

test("reported long titles use bounded MAL queries while match confidence uses the full title", async () => {
  const titles = [
    "Would You Still Crush on Your Older Childhood Friend Even if She Was a Naughty Girl?",
    "An Extraordinarily Long Anthology Title - The Extended English Subtitle and Collected Chapters",
    "Yuutousei ni Onanie o Miseru Hanashi | A Very Long English Translation of the Original Gallery Title [Ongoing]",
  ];
  for (const title of titles) {
    let calls = 0;
    globalThis.fetch = async (input) => {
      calls++;
      const keyword = new URL(String(input)).searchParams.get("q")!;
      // Reproduce the upstream rejection, rather than accept any request.
      if (Array.from(keyword).length > 64)
        return Response.json(
          { error: "bad_request", message: "invalid q" },
          { status: 400 }
        );
      assert.ok(title.startsWith(keyword));
      return Response.json({
        data: [{ node: { id: 42, title, type: "manga" } }],
      });
    };
    const outcome = await autoMatch(
      { id: 1, name: title },
      {
        providerOrder: ["myanimelist"],
        enabledProviders: ["myanimelist"],
        credentials: { myanimelist: { clientId: "fixture-client-id" } },
        searchAll: true,
      }
    );
    assert.equal(outcome.matched, true);
    assert.equal(
      outcome.best?.score,
      1,
      "score against the original title, not the shortened query"
    );
    assert.deepEqual(outcome.errors, {});
    assert.deepEqual(outcome.searchedProviders, ["myanimelist"]);
    assert.equal(
      calls,
      1,
      "do not submit an invalid query or need a fallback request"
    );
  }
});

test("MAL accepts search boundaries and truncates Unicode without corrupting characters", async () => {
  const queries = [
    "abc",
    "x".repeat(64),
    "x".repeat(63) + "📚 trailing text",
    "日本語".repeat(30),
  ];
  for (const query of queries) {
    globalThis.fetch = async (input) => {
      const keyword = new URL(String(input)).searchParams.get("q")!;
      assert.equal(keyword, Array.from(query).slice(0, 64).join(""));
      assert.ok(Array.from(keyword).length <= 64);
      assert.ok(
        !keyword.includes("\uFFFD"),
        "do not replace a split Unicode character"
      );
      return Response.json({ data: [] });
    };
    assert.deepEqual(await myAnimeListProvider.search(query), []);
  }
});

test("MAL skips empty or too-short keywords without sending invalid requests", async () => {
  globalThis.fetch = async () => {
    throw new Error("No request expected");
  };
  for (const query of ["", " ", "\n\t", "a", "ab", " a ", " a\n "]) {
    assert.deepEqual(await myAnimeListProvider.search(query), []);
  }
});

test("MAL still reports genuine query, authentication and provider errors", async () => {
  for (const [status, message] of [
    [400, "invalid q"],
    [400, "Invalid client id"],
    [401, "invalid_token"],
    [403, "forbidden"],
  ] as const) {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return Response.json({ error: "bad_request", message }, { status });
    };
    await assert.rejects(
      myAnimeListProvider.search("Sample title"),
      (error) =>
        error instanceof Error &&
        error.message.includes(`HTTP ${status}`) &&
        error.message.includes(message)
    );
    assert.equal(calls, 1, "do not retry or hide permanent provider failures");
  }
});

test("MAL includes adult results and scores official alternate titles while preserving media types", async () => {
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.searchParams.get("nsfw") !== "true")
      return Response.json({ data: [] });
    return Response.json({
      data: [
        {
          node: {
            id: 42,
            title: "Different romanized title",
            alternative_titles: {
              en: "Gallery title",
              ja: "日本語",
              synonyms: ["Another title"],
            },
            media_type: "doujinshi",
            start_date: "2020-01-01",
          },
        },
      ],
    });
  };
  const result = await autoMatch(
    { id: 1, name: "Gallery title" },
    {
      providerOrder: ["myanimelist"],
      enabledProviders: ["myanimelist"],
      credentials: { myanimelist: { clientId: "fixture-client-id" } },
      searchAll: true,
    }
  );
  assert.equal(result.best?.score, 1);
  assert.equal(result.best?.providerId, "myanimelist");
  assert.equal(result.best?.type, "COMIC");
  assert.equal(result.best?.year, 2020);
});

test("MAL metadata requests official author fields and keeps alternate title choices and publishing status", async () => {
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.myanimelist.net");
    assert.equal(url.pathname, "/v2/manga/42");
    assert.ok(
      url.searchParams.get("fields")?.includes("authors{first_name,last_name}")
    );
    return Response.json({
      id: 42,
      title: "Original title",
      alternative_titles: {
        en: "English title",
        ja: "",
        synonyms: ["Other title"],
      },
      status: "currently_publishing",
      authors: [
        {
          node: { id: 1, first_name: "Myuuto", last_name: "Akatsuki" },
          role: "Story & Art",
        },
      ],
    });
  };
  const result = await myAnimeListProvider.getSeriesMetadata("42");
  assert.deepEqual(result.titleOptions, [
    "Original title",
    "English title",
    "Other title",
  ]);
  assert.deepEqual(result.titlesByLanguage, {
    english: "English title",
    romaji: "Original title",
  });
  assert.deepEqual(result.artists, ["Myuuto Akatsuki"]);
  assert.deepEqual(result.writers, ["Myuuto Akatsuki"]);
  assert.equal(result.status, "ONGOING");
});

test("MAL caches search and series metadata, deduplicates inflight calls, and bypasses cache on refresh", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let searchCalls = 0;
  let detailCalls = 0;
  const gate = Promise.withResolvers<void>();
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/v2/manga") {
      searchCalls++;
      return Response.json({
        data: [{ node: { id: 99, title: `MAL Search v${searchCalls}` } }],
      });
    }
    if (url.pathname === "/v2/manga/99") {
      detailCalls++;
      if (detailCalls === 1) await gate.promise;
      return Response.json({
        id: 99,
        title: `MAL Detail v${detailCalls}`,
        status: "finished",
      });
    }
    throw new Error(`Unexpected fetch: ${url.href}`);
  };

  const s1 = await myAnimeListProvider.search("Cached MAL");
  const s2 = await myAnimeListProvider.search("Cached MAL");
  assert.equal(searchCalls, 1);
  assert.equal(s1[0]?.title, "MAL Search v1");
  assert.equal(s2[0]?.title, "MAL Search v1");

  const p1 = myAnimeListProvider.getSeriesMetadata("99");
  const p2 = myAnimeListProvider.getSeriesMetadata("99");
  gate.resolve();
  const [m1, m2] = await Promise.all([p1, p2]);
  assert.equal(detailCalls, 1);
  assert.equal(m1.title, "MAL Detail v1");
  assert.equal(m2.title, "MAL Detail v1");

  const refreshed = await myAnimeListProvider.getSeriesMetadata(
    "99",
    undefined,
    { bypassCache: true }
  );
  assert.equal(detailCalls, 2);
  assert.equal(refreshed.title, "MAL Detail v2");

  t.mock.timers.tick(5 * 60_000 + 1);
  const expired = await myAnimeListProvider.getSeriesMetadata("99");
  assert.equal(detailCalls, 3);
  assert.equal(expired.title, "MAL Detail v3");
});

test("MAL release years are the ones written, whatever the server's time zone", async (t) => {
  const zone = process.env.TZ;
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  // West of UTC, midnight UTC on 1 January is still the year before.
  process.env.TZ = "America/Los_Angeles";
  const dates = ["1997", "1997-01", "1997-01-01", "1997-06-15"];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/v2/manga")
      return Response.json({
        data: dates.map((start_date, index) => ({
          node: { id: index + 1, title: `Series ${index + 1}`, start_date },
        })),
      });
    const id = Number(url.pathname.split("/").at(-1));
    return Response.json({
      id,
      title: `Series ${id}`,
      start_date: dates[id - 1],
    });
  };
  assert.deepEqual(
    (await myAnimeListProvider.search("Series")).map((result) => result.year),
    [1997, 1997, 1997, 1997]
  );
  for (const [index, releaseDate] of [
    "1997-01-01",
    "1997-01-01",
    "1997-01-01",
    "1997-06-15",
  ].entries()) {
    const meta = await myAnimeListProvider.getSeriesMetadata(String(index + 1));
    assert.equal(meta.year, 1997, dates[index]);
    assert.equal(meta.releaseDate, releaseDate);
  }
});

test("MAL filters search results to novels for NOVEL searches and reports media type on metadata", async () => {
  let searchRequests = 0;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/v2/manga") {
      searchRequests++;
      return Response.json({
        data: [
          { node: { id: 1, title: "Autumn Letters", media_type: "manga" } },
          {
            node: { id: 2, title: "Autumn Letters", media_type: "light_novel" },
          },
          { node: { id: 3, title: "Autumn Letters", media_type: "novel" } },
          { node: { id: 4, title: "Autumn Letters", media_type: "one_shot" } },
        ],
      });
    }
    if (url.pathname === "/v2/manga/2")
      return Response.json({
        id: 2,
        title: "Autumn Letters",
        media_type: "light_novel",
      });
    if (url.pathname === "/v2/manga/1")
      return Response.json({
        id: 1,
        title: "Autumn Letters",
        media_type: "manga",
      });
    throw new Error(`Unexpected URL: ${url.href}`);
  };

  const novelResults = await myAnimeListProvider.search(
    "Autumn Letters",
    "NOVEL"
  );
  assert.deepEqual(
    novelResults.map((r) => [r.providerSeriesId, r.type]),
    [
      ["2", "NOVEL"],
      ["3", "NOVEL"],
    ]
  );

  // Manga search reuses the cached MAL search response and keeps every entry.
  const mangaResults = await myAnimeListProvider.search(
    "Autumn Letters",
    "MANGA"
  );
  assert.equal(searchRequests, 1);
  assert.deepEqual(
    mangaResults.map((r) => [r.providerSeriesId, r.oneShot]),
    [
      ["1", false],
      ["2", false],
      ["3", false],
      ["4", true],
    ]
  );

  assert.equal(
    (await myAnimeListProvider.getSeriesMetadata("2")).type,
    "NOVEL"
  );
  assert.equal(
    (await myAnimeListProvider.getSeriesMetadata("1")).type,
    "MANGA"
  );
});
