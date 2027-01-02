import assert from "node:assert/strict";
import { after, afterEach, before, describe, it, test } from "node:test";
import { AniListProvider, anilistProvider } from "../src/providers/anilist.js";
import {
  AniListClient,
  anilistPacing,
} from "../src/providers/anilistClient.js";
import { autoMatch } from "../src/match/autoMatcher.js";
import { getProvider } from "../src/providers/registry.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Minimal Media payload — only the fields getSeriesMetadata consumes. */
const mediaPayload = (media: Record<string, unknown>) =>
  Response.json({ data: { Media: media } });

describe("AniListProvider title options", () => {
  const savedPacing = { ...anilistPacing };

  before(() => {
    // Pace the shared AniList client in milliseconds instead of seconds.
    Object.assign(anilistPacing, { minIntervalMs: 0, retryBaseMs: 1 });
  });

  after(() => {
    Object.assign(anilistPacing, savedPacing);
  });

  it("offers every known title (main fields + synonyms) as titleOptions, deduped and trimmed (captured manga 142089)", async () => {
    globalThis.fetch = async () =>
      mediaPayload({
        id: 142089,
        // userPreferred mirrors romaji when the caller has no language preference;
        // the community synonym carries a leading space.
        title: {
          romaji: "Kako ni Modotte Akogare no Onee-san wo Netottemita",
          english: null,
          native: "過去に戻って憧れのお姉さんを寝取ってみた",
          userPreferred: "Kako ni Modotte Akogare no Onee-san wo Netottemita",
        },
        format: "MANGA",
        coverImage: {
          extraLarge: "https://img.example/cover.jpg",
          large: null,
        },
        description: "<p>A story.</p>",
        startDate: { year: 2019, month: 1, day: 1 },
        genres: ["Drama"],
        tags: [{ name: "Harem" }],
        status: "FINISHED",
        synonyms: [" I Went Back In Time To Do NTR With My Beloved Onee-san"],
      });

    const meta = await anilistProvider.getSeriesMetadata("142089");
    assert.equal(
      meta.title,
      "Kako ni Modotte Akogare no Onee-san wo Netottemita"
    );
    assert.deepEqual(meta.titleOptions, [
      "Kako ni Modotte Akogare no Onee-san wo Netottemita",
      "過去に戻って憧れのお姉さんを寝取ってみた",
      "I Went Back In Time To Do NTR With My Beloved Onee-san",
    ]);
  });

  it("includes the english title and drops null fields without duplicates", async () => {
    globalThis.fetch = async () =>
      mediaPayload({
        id: 1,
        title: {
          romaji: "Romaji Title",
          english: "English Title",
          native: "ローマ字タイトル",
          userPreferred: "Romaji Title",
        },
        format: "MANGA",
        coverImage: {},
        description: "",
        startDate: null,
        genres: [],
        tags: [],
        status: "RELEASING",
        synonyms: null,
      });

    const meta = await anilistProvider.getSeriesMetadata("1");
    assert.deepEqual(meta.titlesByLanguage, {
      english: "English Title",
      romaji: "Romaji Title",
      native: "ローマ字タイトル",
    });
    assert.deepEqual(meta.titleOptions, [
      "Romaji Title",
      "English Title",
      "ローマ字タイトル",
    ]);
  });

  it("keeps the display title in titleOptions when only a native title exists", async () => {
    globalThis.fetch = async () =>
      mediaPayload({
        id: 2,
        title: {
          romaji: null,
          english: null,
          native: "ネイティブのみ",
          userPreferred: null,
        },
        format: "MANGA",
        coverImage: {},
        description: "",
        startDate: null,
        genres: [],
        tags: [],
        status: "FINISHED",
        synonyms: ["Another Name"],
      });

    const meta = await anilistProvider.getSeriesMetadata("2");
    assert.equal(meta.title, "ネイティブのみ");
    assert.deepEqual(meta.titleOptions, ["ネイティブのみ", "Another Name"]);
  });
});

const ok = () => Response.json({ data: { Page: { media: [] } } });
const limited = (
  headers?: ConstructorParameters<typeof Headers>[0],
  status = 429
) =>
  Response.json(
    { data: null, errors: [{ status: 429, message: "Too Many Requests." }] },
    { status, headers }
  );

describe("AniList rate limits", () => {
  const epoch = 1_700_000_000_000;
  function fixture() {
    let now = epoch;
    const waits: number[] = [];
    const client = new AniListClient({
      now: () => now,
      wait: async (ms, signal) => {
        signal?.throwIfAborted();
        waits.push(ms);
        now += ms;
      },
    });
    return { client, waits, now: () => now };
  }

  test("concurrent search, metadata and artist requests share serialization and a safe default pace", async () => {
    const f = fixture(),
      starts: number[] = [];
    let release!: () => void;
    const first = new Promise<void>((resolve) => {
      release = resolve;
    });
    let active = 0,
      maximum = 0;
    globalThis.fetch = async () => {
      maximum = Math.max(maximum, ++active);
      starts.push(f.now());
      if (starts.length === 1) await first;
      active--;
      return ok();
    };
    const calls = ["search", "metadata", "artists", "works"].map((query) =>
      f.client.post({ query })
    );
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(starts.length, 1);
    release();
    await Promise.all(calls);
    assert.equal(maximum, 1);
    assert.deepEqual(
      starts.map((at) => at - epoch),
      [0, 2100, 4200, 6300]
    );
  });

  test("429 retries the same request after the full Retry-After rather than a 15-second cap", async () => {
    const f = fixture(),
      starts: number[] = [],
      bodies: unknown[] = [];
    globalThis.fetch = async (_input, init) => {
      starts.push(f.now());
      bodies.push(JSON.parse(String(init?.body)));
      return starts.length === 1 ? limited({ "Retry-After": "60" }) : ok();
    };
    const body = { query: "search", variables: { search: "Sample title" } };
    assert.equal((await f.client.post(body)).status, 200);
    assert.deepEqual(bodies, [body, body]);
    assert.ok(starts[1] - starts[0] >= 60_000);
  });

  test("reset timestamps and HTTP-date cooldowns use the later deadline and tolerate clock skew", async () => {
    const f = fixture(),
      starts: number[] = [];
    globalThis.fetch = async () => {
      starts.push(f.now());
      return starts.length === 1
        ? limited({
            Date: new Date(epoch + 120_000).toUTCString(),
            "Retry-After": new Date(epoch + 180_000).toUTCString(),
            "X-RateLimit-Reset": String((epoch + 245_000) / 1000),
          })
        : ok();
    };
    await f.client.post({ query: "search" });
    assert.ok(starts[1] - starts[0] >= 125_000);
    assert.ok(
      f.waits.every((ms) => ms <= 60_000),
      "long waits use cancellable timer-sized chunks without shortening the cooldown"
    );
  });

  test("missing or invalid cooldown headers use a conservative minute and HTTP 200 GraphQL rate errors also retry", async () => {
    for (const headers of [
      undefined,
      { "Retry-After": "invalid", "X-RateLimit-Reset": "not-a-time" },
      { "Retry-After": "-1" },
      { "Retry-After": "1e308", "X-RateLimit-Reset": "1e308" },
    ]) {
      const f = fixture(),
        starts: number[] = [];
      globalThis.fetch = async () => {
        starts.push(f.now());
        return starts.length === 1 ? limited(headers, 200) : ok();
      };
      await f.client.post({ query: "search" });
      assert.equal(starts.length, 2);
      assert.ok(starts[1] - starts[0] >= 60_000);
    }
  });

  test("success headers preempt the next request when quota is exhausted and lower limits slow pacing", async () => {
    const f = fixture(),
      starts: number[] = [];
    globalThis.fetch = async () => {
      starts.push(f.now());
      return starts.length === 1
        ? Response.json(
            { data: {} },
            {
              headers: {
                "X-RateLimit-Limit": "10",
                "X-RateLimit-Remaining": "0",
                "X-RateLimit-Reset": String((epoch + 30_000) / 1000),
              },
            }
          )
        : ok();
    };
    await Promise.all([
      f.client.post({ query: "first" }),
      f.client.post({ query: "second" }),
      f.client.post({ query: "third" }),
    ]);
    assert.ok(starts[1] - starts[0] >= 30_000);
    assert.ok(starts[2] - starts[1] >= 6100);
  });

  test("retries are bounded and a following request still honors the final cooldown", async () => {
    const f = fixture(),
      starts: number[] = [];
    globalThis.fetch = async () => {
      starts.push(f.now());
      return limited({ "Retry-After": "60" });
    };
    assert.equal((await f.client.post({ query: "first" })).status, 429);
    assert.equal(starts.length, 4);
    globalThis.fetch = async () => {
      starts.push(f.now());
      return ok();
    };
    await f.client.post({ query: "next gallery" });
    assert.ok(starts[4] - starts[3] >= 60_000);
  });

  test("permanent HTTP and GraphQL failures are returned once; transient failures and network errors can recover", async () => {
    for (const status of [400, 401, 403, 404, 200]) {
      const f = fixture();
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        return Response.json(
          { errors: [{ status: 400, message: "Invalid query" }] },
          { status }
        );
      };
      assert.equal((await f.client.post({ query: "invalid" })).status, status);
      assert.equal(calls, 1);
    }
    const f = fixture();
    let calls = 0;
    globalThis.fetch = async () => {
      if (++calls === 1) throw new Error("Network unavailable");
      return calls === 2 ? new Response("Unavailable", { status: 503 }) : ok();
    };
    assert.equal((await f.client.post({ query: "search" })).status, 200);
    assert.equal(calls, 3);
  });

  test("cancelling during a cooldown stops retries immediately and leaves the shared cooldown in place", async () => {
    let now = epoch,
      calls = 0;
    const controller = new AbortController(),
      reason = new Error("Cancelled");
    const client = new AniListClient({
      now: () => now,
      wait: async (ms, signal) => {
        if (signal) {
          controller.abort(reason);
          signal.throwIfAborted();
        }
        now += ms;
      },
    });
    globalThis.fetch = async () => {
      calls++;
      return limited({ "Retry-After": "60" });
    };
    await assert.rejects(
      client.post({ query: "cancel me" }, controller.signal),
      (error) => error === reason
    );
    assert.equal(calls, 1);
    globalThis.fetch = async () => {
      calls++;
      return ok();
    };
    await client.post({ query: "next request" });
    assert.ok(now - epoch >= 60_000);
  });

  test("cancelling a queued caller returns promptly without bypassing or poisoning the queue", async () => {
    const f = fixture();
    let calls = 0,
      release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    globalThis.fetch = async () => {
      if (++calls === 1) await pending;
      return ok();
    };
    const first = f.client.post({ query: "first" });
    const controller = new AbortController(),
      reason = new Error("Cancelled queued request");
    const queued = f.client.post({ query: "cancelled" }, controller.signal);
    const next = f.client.post({ query: "next" });
    controller.abort(reason);
    await assert.rejects(queued, (error) => error === reason);
    assert.equal(calls, 1);
    release();
    await Promise.all([first, next]);
    assert.equal(calls, 2);
  });

  test("a recovered rate limit returns matching candidates without recording a provider error", async () => {
    const f = fixture();
    let calls = 0;
    globalThis.fetch = async () =>
      ++calls === 1
        ? limited({ "Retry-After": "60" })
        : Response.json({
            data: {
              Page: {
                media: [
                  {
                    id: 42,
                    title: { romaji: "Sample title" },
                    format: "MANGA",
                  },
                ],
              },
            },
          });
    const provider = getProvider("anilist")!,
      originalSearch = provider.search;
    const actual = new AniListProvider(f.client);
    provider.search = actual.search.bind(actual);
    try {
      const result = await autoMatch(
        { id: 1, name: "Sample title" },
        {
          providerOrder: ["anilist"],
          credentials: {},
          searchAll: true,
        }
      );
      assert.equal(result.best?.providerSeriesId, "42");
      assert.deepEqual(result.errors, {});
    } finally {
      provider.search = originalSearch;
    }
  });

  test("match cancellation during rate-limit recovery propagates instead of becoming a provider warning", async () => {
    const controller = new AbortController(),
      reason = new Error("Job cancelled");
    const client = new AniListClient({
      now: () => epoch,
      wait: async (_ms, signal) => {
        controller.abort(reason);
        signal?.throwIfAborted();
      },
    });
    globalThis.fetch = async () => limited({ "Retry-After": "60" });
    const provider = getProvider("anilist")!,
      originalSearch = provider.search;
    const actual = new AniListProvider(client);
    provider.search = actual.search.bind(actual);
    try {
      await assert.rejects(
        autoMatch(
          { id: 1, name: "Sample title" },
          {
            providerOrder: ["anilist"],
            credentials: {},
            signal: controller.signal,
          }
        ),
        (error) => error === reason
      );
    } finally {
      provider.search = originalSearch;
    }
  });
});

describe("AniList search", () => {
  const registry = getProvider("anilist")!;
  const originalSearch = registry.search;

  afterEach(() => {
    registry.search = originalSearch;
  });

  function provider() {
    let now = Date.now();
    const result = new AniListProvider(
      new AniListClient({
        now: () => now,
        wait: async (ms) => {
          now += ms;
        },
      })
    );
    registry.search = result.search.bind(result);
    return result;
  }

  const options = {
    providerOrder: ["anilist"],
    credentials: {},
    searchAll: true,
  };

  test("reported compound gallery discovers AniList 206397 through the primary title and ONE_SHOT format", async () => {
    provider();
    const primary = "Warui Ko to no Bukiyou de Ecchi na Kyoudou Seikatsu";
    const english = "Living With a Brat Who Won't be Honest!";
    const title = `${primary} | ${english}`,
      searches: string[] = [];
    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      searches.push(body.variables.search);
      // Reproduce the actual AniList search: the compound string returns nothing;
      // the primary title returns the work only when ONE_SHOT is allowed.
      const media =
        body.variables.search === primary && /\bONE_SHOT\b/.test(body.query)
          ? [
              {
                id: 206397,
                title: { romaji: primary },
                format: "ONE_SHOT",
                synonyms: [],
              },
            ]
          : [];
      return Response.json({ data: { Page: { media } } });
    };
    const result = await autoMatch({ id: 1, name: title }, options);
    assert.equal(result.matched, true);
    assert.equal(result.best?.providerSeriesId, "206397");
    assert.equal(result.best?.type, "MANGA");
    assert.ok(result.best!.score >= 0.72);
    assert.deepEqual(searches, [title, primary, english]);
    assert.deepEqual(result.errors, {});
  });

  test("AniList search returns English, native and synonym titles for matching", async () => {
    const actual = provider();
    globalThis.fetch = async (_input, init) => {
      assert.match(JSON.parse(String(init?.body)).query, /\bsynonyms\b/);
      return Response.json({
        data: {
          Page: {
            media: [
              {
                id: 42,
                title: {
                  romaji: "Different title",
                  english: "English gallery title",
                  native: "Native title",
                },
                synonyms: [
                  "  Synonym gallery title  ",
                  "English gallery title",
                  "",
                  null,
                ],
                format: "ONE_SHOT",
              },
            ],
          },
        },
      });
    };
    const [candidate] = await actual.search("English gallery title");
    assert.equal(candidate.oneShot, true);
    assert.deepEqual(candidate.altTitles, [
      "Different title",
      "English gallery title",
      "Native title",
      "Synonym gallery title",
    ]);
    for (const title of ["English gallery title", "Synonym gallery title"]) {
      const result = await autoMatch({ id: 1, name: title }, options);
      assert.equal(result.best?.score, 1);
      assert.equal(result.best?.title, title);
    }
  });

  test("novel-only AniList searches stay restricted to novels", async () => {
    const actual = provider();
    globalThis.fetch = async (_input, init) => {
      assert.match(
        JSON.parse(String(init?.body)).query,
        /format_in: \[NOVEL\]/
      );
      return Response.json({
        data: {
          Page: {
            media: [
              {
                id: 1,
                idMal: 21,
                title: { romaji: "A novel" },
                format: "NOVEL",
              },
              { id: 2, title: { romaji: "A one-shot" }, format: "ONE_SHOT" },
            ],
          },
        },
      });
    };
    assert.deepEqual(
      (await actual.search("A novel", "NOVEL")).map(
        ({ providerSeriesId, sameWork }) => [providerSeriesId, sameWork]
      ),
      [["1", { myanimelist: "21" }]]
    );
  });
});

describe("AniListProvider batch metadata and error handling", () => {
  const savedPacing = { ...anilistPacing };

  before(() => {
    Object.assign(anilistPacing, { minIntervalMs: 0, retryBaseMs: 1 });
  });

  after(() => {
    Object.assign(anilistPacing, savedPacing);
  });

  test("AniListProvider.getSeriesMetadataBatch chunks requests and maps results by ID", async () => {
    const postPayloads: Record<string, unknown>[] = [];
    const provider = new AniListProvider({
      post: async (payload: {
        query: string;
        variables: Record<string, unknown>;
      }) => {
        postPayloads.push(payload.variables);
        const ids = (payload.variables.ids as number[]) ?? [];
        return {
          status: 200,
          data: {
            data: {
              Page: {
                media: ids.map((id) => ({
                  id,
                  title: { romaji: `Series ${id}`, english: `Series EN ${id}` },
                  synonyms: [],
                  format: "MANGA",
                  coverImage: { extraLarge: `https://img.test/${id}.jpg` },
                  description: "<p>Desc</p>",
                  startDate: { year: 2022, month: 4, day: 1 },
                  genres: ["Action"],
                  tags: [{ name: "School", userId: 1 }],
                  status: "FINISHED",
                })),
              },
            },
          },
        };
      },
    } as never);

    const ids = Array.from({ length: 55 }, (_, i) => String(i + 1));
    ids.push("not-a-number", "1");
    const result = await provider.getSeriesMetadataBatch(ids);
    assert.equal(result.size, 55);
    assert.equal(postPayloads.length, 2);
    assert.equal((postPayloads[0].ids as number[]).length, 50);
    assert.equal((postPayloads[1].ids as number[]).length, 5);
    assert.equal(result.get("55")?.title, "Series 55");
    assert.equal(result.get("55")?.status, "COMPLETED");
  });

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
            startDate: { year: 2020 },
            genres: [],
            tags: [],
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
