import assert from "node:assert/strict";
import { test } from "node:test";
import type { DoujinSource } from "../src/contracts/doujin.js";
import { doujinProviders } from "../src/downloader/providers.js";
import { SuggestionsSkipped } from "../src/downloader/types.js";
import { unifiedSuggestions } from "../src/services/unifiedSuggestions.js";
import { parseCommonQuery } from "../src/services/unifiedQuery.js";

test("unified completion deduplicates shared filters and survives a failed provider", async () => {
  const original = Object.values(doujinProviders).map((p) => p.suggest);
  try {
    doujinProviders.hitomi.suggest = async () => [
      {
        source: "hitomi",
        type: "artist",
        name: "sample_artist",
        filter: "artist:sample_artist",
      },
      { source: "hitomi", type: "type", name: "unsupported type" },
    ];
    doujinProviders.nhentai.suggest = async () => [
      { source: "nhentai", type: "artist", name: "Sample Artist", count: 99 },
      { source: "nhentai", type: "group", name: "sample circle" },
    ];
    doujinProviders.ehentai.suggest = async () => {
      throw new Error("unavailable");
    };
    const result = await unifiedSuggestions("sample");
    assert.deepEqual(
      result.map((s) => s.filter),
      ['artist:"sample artist"', 'group:"sample circle"']
    );
    assert.ok(
      result.every(
        (s) => !parseCommonQuery(s.filter!).error && s.count === undefined
      )
    );
    assert.deepEqual(
      (await unifiedSuggestions("artists:sam")).map((s) => s.type),
      ["artist"]
    );
    assert.deepEqual(await unifiedSuggestions("pages:20"), []);
  } finally {
    Object.values(doujinProviders).forEach((p, index) => {
      p.suggest = original[index];
    });
  }
});

/** Run with each source answering from its own list of `[type, name]` tags. */
async function withTags(
  tags: Record<DoujinSource, [type: string, name: string][]>,
  run: (lookups: Record<DoujinSource, string[]>) => Promise<void>
) {
  const originals = Object.values(doujinProviders).map((p) => p.suggest);
  const lookups: Record<DoujinSource, string[]> = {
    hitomi: [],
    nhentai: [],
    ehentai: [],
  };
  try {
    for (const provider of Object.values(doujinProviders))
      provider.suggest = async (query) => {
        lookups[provider.id].push(query);
        const field = /^([a-z]+):/.exec(query)?.[1];
        return tags[provider.id]
          .filter(
            // E-Hentai answers `tag:` from every namespace; the others only
            // from the one asked for.
            ([type]) =>
              !field ||
              type === field ||
              (provider.id === "ehentai" && field === "tag")
          )
          .map(([type, name]) => ({ source: provider.id, type, name }));
      };
    await run(lookups);
  } finally {
    Object.values(doujinProviders).forEach((p, index) => {
      p.suggest = originals[index];
    });
  }
}

const GLASSES = {
  hitomi: [
    ["female", "glasses"],
    ["male", "glasses"],
    ["tag", "glass_box"],
    ["type", "glass"],
  ],
  nhentai: [
    ["tag", "glasses"],
    ["artist", "glass artist"],
  ],
  ehentai: [
    ["female", "glasses"],
    ["mixed", "glasses group"],
    ["other", "glass box"],
    ["cosplayer", "glassy"],
  ],
} satisfies Record<DoujinSource, [string, string][]>;

for (const { query, expected } of [
  {
    query: "glass",
    expected: [
      'female:"glasses"',
      'tag:"glasses"',
      'male:"glasses"',
      'artist:"glass artist"',
      'tag:"glasses group"',
      'tag:"glass box"',
    ],
  },
  {
    query: "tag:glass",
    expected: ['tag:"glass box"', 'tag:"glasses"', 'tag:"glasses group"'],
  },
  {
    query: "tags:glass",
    expected: ['tag:"glass box"', 'tag:"glasses"', 'tag:"glasses group"'],
  },
  { query: "female:glass", expected: ['female:"glasses"'] },
  { query: "male:glass", expected: ['male:"glasses"'] },
  { query: "mixed:glass", expected: [] },
]) {
  test(`autocomplete for ${query} offers every source's tags as shared filters`, async () => {
    await withTags(GLASSES, async () => {
      const result = await unifiedSuggestions(query);
      assert.deepEqual(
        result.map((s) => s.filter),
        expected
      );
      for (const { filter } of result)
        assert.equal(parseCommonQuery(filter!).error, undefined, filter);
    });
  });
}

test("autocomplete leaves out names the search would refuse", async () => {
  await withTags(
    {
      hitomi: [["language", "english"]],
      nhentai: [["language", "translated"]],
      ehentai: [["language", "rewrite"]],
    },
    async () => {
      assert.deepEqual(
        (await unifiedSuggestions("language:")).map((s) => s.filter),
        ['language:"english"']
      );
    }
  );
});

test("a stalled provider cannot indefinitely hold up unified suggestions", async () => {
  const original = Object.values(doujinProviders).map((p) => p.suggest);
  try {
    doujinProviders.hitomi.suggest = async () => [
      { source: "hitomi", type: "language", name: "english" },
    ];
    doujinProviders.nhentai.suggest = async () => [];
    doujinProviders.ehentai.suggest = async () => new Promise(() => {});
    assert.equal(
      (await unifiedSuggestions("language:en"))[0].filter,
      'language:"english"'
    );
  } finally {
    Object.values(doujinProviders).forEach((p, index) => {
      p.suggest = original[index];
    });
  }
});

/** Resolve with `value` after `ms`, or never when the caller gives up first. */
const after = <T>(ms: number, value: T, signal?: AbortSignal) =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => resolve(value), ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    });
  });

test("throttled sources cannot hold Hitomi's answer back for the full deadline", async () => {
  const original = Object.values(doujinProviders).map((p) => p.suggest);
  const budgets: Array<number | undefined> = [];
  try {
    doujinProviders.hitomi.suggest = async (_q, _l, _c, signal, options) => {
      budgets.push(options?.waitBudgetMs);
      return after(
        30,
        [{ source: "hitomi" as const, type: "artist", name: "quick_artist" }],
        signal
      );
    };
    // Throttled lanes: their answers would only arrive long after the deadline.
    for (const provider of [doujinProviders.nhentai, doujinProviders.ehentai])
      provider.suggest = async (_q, _l, _c, signal, options) => {
        budgets.push(options?.waitBudgetMs);
        return after(5_000, [], signal);
      };

    const started = Date.now();
    const result = await unifiedSuggestions("quick");
    const elapsed = Date.now() - started;

    assert.deepEqual(
      result.map((s) => s.filter),
      ['artist:"quick artist"']
    );
    assert.ok(elapsed < 1_500, `answered after ${elapsed}ms`);
    assert.equal(budgets.length, 3);
    for (const budget of budgets)
      assert.ok(
        budget !== undefined && budget > 0 && budget <= 2_000,
        `every source is told how long it may wait (got ${budget})`
      );
  } finally {
    Object.values(doujinProviders).forEach((p, index) => {
      p.suggest = original[index];
    });
  }
});

test("sources answering shortly after the first are merged in rank order; later ones are cut off", async () => {
  const original = Object.values(doujinProviders).map((p) => p.suggest);
  try {
    doujinProviders.hitomi.suggest = async (_q, _l, _c, signal) =>
      after(
        20,
        [
          { source: "hitomi" as const, type: "artist", name: "grace_one" },
          { source: "hitomi" as const, type: "artist", name: "grace_three" },
        ],
        signal
      );
    // Answers within the grace window after Hitomi's first answer.
    doujinProviders.nhentai.suggest = async (_q, _l, _c, signal) =>
      after(
        170,
        [
          { source: "nhentai" as const, type: "artist", name: "grace two" },
          { source: "nhentai" as const, type: "artist", name: "grace four" },
        ],
        signal
      );
    // Answers well after the grace window, though inside the old deadline.
    doujinProviders.ehentai.suggest = async (_q, _l, _c, signal) =>
      after(
        1_500,
        [{ source: "ehentai" as const, type: "artist", name: "grace late" }],
        signal
      );

    const started = Date.now();
    const result = await unifiedSuggestions("grace");
    const elapsed = Date.now() - started;

    assert.deepEqual(
      result.map((s) => s.name),
      ["grace one", "grace two", "grace three", "grace four"]
    );
    assert.ok(elapsed < 1_200, `cut off after ${elapsed}ms`);
  } finally {
    Object.values(doujinProviders).forEach((p, index) => {
      p.suggest = original[index];
    });
  }
});

test("an empty answer starts the grace window like any other answer", async () => {
  const original = Object.values(doujinProviders).map((p) => p.suggest);
  try {
    // Hitomi knows the term has no tags and says so at once.
    doujinProviders.hitomi.suggest = async () => [];
    doujinProviders.nhentai.suggest = async (_q, _l, _c, signal) =>
      after(
        150,
        [{ source: "nhentai" as const, type: "artist", name: "in window" }],
        signal
      );
    // Past the window Hitomi's answer opened, though it would still fit a
    // window opened by the first non-empty answer.
    doujinProviders.ehentai.suggest = async (_q, _l, _c, signal) =>
      after(
        550,
        [{ source: "ehentai" as const, type: "artist", name: "too late" }],
        signal
      );

    const started = Date.now();
    const result = await unifiedSuggestions("window");
    const elapsed = Date.now() - started;

    assert.deepEqual(
      result.map((s) => s.name),
      ["in window"]
    );
    assert.ok(elapsed < 500, `cut off after ${elapsed}ms`);
  } finally {
    Object.values(doujinProviders).forEach((p, index) => {
      p.suggest = original[index];
    });
  }
});

test("skipped and failed sources do not start the grace window", async () => {
  const original = Object.values(doujinProviders).map((p) => p.suggest);
  try {
    // Throttled past its wait budget: the source skips the lookup.
    doujinProviders.hitomi.suggest = async () => {
      throw new SuggestionsSkipped();
    };
    doujinProviders.nhentai.suggest = async () => {
      throw new Error("unavailable");
    };
    doujinProviders.ehentai.suggest = async (_q, _l, _c, signal) =>
      after(
        600,
        [{ source: "ehentai" as const, type: "artist", name: "only here" }],
        signal
      );

    assert.deepEqual(
      (await unifiedSuggestions("only")).map((s) => s.name),
      ["only here"]
    );
  } finally {
    Object.values(doujinProviders).forEach((p, index) => {
      p.suggest = original[index];
    });
  }
});
