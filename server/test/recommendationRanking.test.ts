import assert from "node:assert/strict";
import { test } from "node:test";
import type { DoujinSearchResult } from "../src/downloader/types.js";
import {
  rankCandidates,
  selectBalancedRecommendations,
  selectRecommendations,
  workKey,
  type Candidate,
} from "../src/services/recommendationRanking.js";

function candidate(
  id: string,
  overrides: Partial<DoujinSearchResult> = {},
  terms: string[] = []
): Candidate {
  return {
    result: {
      source: "hitomi",
      galleryId: id,
      title: `Work ${id}`,
      artists: [`Artist ${id}`],
      tags: [],
      ...overrides,
    },
    score: 1,
    reasons: terms.map((term) => term.replace(":", " ")),
    matched: new Set(terms),
  };
}

function seeded(seed: number): () => number {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

const ids = (items: DoujinSearchResult[]): string[] =>
  items.map((item) => item.galleryId);

test("a distinctive matched tag outranks an equally weighted ubiquitous tag", () => {
  const pool = [
    candidate("common", { tags: ["ubiquitous"] }, ["tag:ubiquitous"]),
    candidate("distinctive", { tags: ["ubiquitous", "distinctive"] }, [
      "tag:distinctive",
    ]),
    ...Array.from({ length: 8 }, (_, i) =>
      candidate(`other-${i}`, { tags: ["ubiquitous"] })
    ),
  ];
  rankCandidates(
    pool,
    new Map([
      ["tag:ubiquitous", 12],
      ["tag:distinctive", 12],
    ]),
    null
  );
  assert.ok(
    pool[1].score > pool[0].score,
    "candidate-pool prevalence should reduce the common tag signal"
  );
});

test("ownership frequency is damped and repeated ranking does not accumulate language credit", () => {
  const pool = [
    candidate("small", {}, ["artist:small"]),
    candidate("large", {}, ["artist:large"]),
    candidate("language", { language: " English " }, ["artist:small"]),
    candidate("other-source", { source: "nhentai", language: "english" }, [
      "artist:small",
    ]),
  ];
  const weights = new Map([
    ["artist:small", 1],
    ["artist:large", 100],
  ]);
  rankCandidates(pool, weights, "english");
  assert.ok(pool[1].score > pool[0].score);
  assert.ok(
    pool[1].score < pool[0].score * 10,
    "a hundredfold ownership count should not dominate linearly"
  );
  assert.equal(pool[2].score - pool[0].score, 1.5);
  assert.equal(
    pool[3].score,
    pool[0].score,
    "existing provider-specific language treatment is preserved"
  );
  const firstScores = pool.map((entry) => entry.score);
  rankCandidates(pool, weights, "english");
  assert.deepEqual(
    pool.map((entry) => entry.score),
    firstScores
  );
});

test("shared tags and series never impose a hard cap on distinct artists", () => {
  const pool = Array.from({ length: 6 }, (_, i) =>
    candidate(`shared-${i}`, { tags: ["romance"] }, [
      "tag:romance",
      "series:shared",
    ])
  );
  const first = selectRecommendations(pool, 6, seeded(42));
  assert.deepEqual(
    new Set(ids(first)),
    new Set(pool.map((entry) => entry.result.galleryId))
  );
  assert.deepEqual(
    ids(selectRecommendations(pool, 6, seeded(42))),
    ids(first),
    "same seed and input must yield the same picks"
  );
  assert.ok(
    new Set(
      Array.from({ length: 8 }, (_, seed) =>
        ids(selectRecommendations(pool, 6, seeded(seed))).join(",")
      )
    ).size > 1,
    "selection should rotate with the seed rather than always sorting by score"
  );
});

test("tag and series overlap lowers draw priority without forbidding the candidate", () => {
  const previous = {
    ...candidate("previous", { tags: ["romance"] }, ["series:shared"]).result,
    reasons: ["series shared"],
  };
  const repeated = candidate("repeated", { tags: ["romance"] }, [
    "series:shared",
  ]);
  const distinct = candidate("distinct");
  // This draw picks the first of two equal weights without overlap, but the
  // second once the first shares both a tag and a series with the prior pass.
  assert.deepEqual(
    ids(selectRecommendations([repeated, distinct], 1, () => 0.4)),
    ["repeated"]
  );
  assert.deepEqual(
    ids(selectRecommendations([repeated, distinct], 1, () => 0.4, [previous])),
    ["distinct"]
  );
  assert.deepEqual(
    new Set(
      ids(selectRecommendations([repeated, distinct], 2, seeded(6), [previous]))
    ),
    new Set(["repeated", "distinct"])
  );
});

test("actual artists are capped even when absent from the taste profile, including coartists and earlier passes", () => {
  const pool = [
    candidate("first", { artists: ["Non-Profile Artist", "Collaborator"] }),
    candidate("same", { artists: [" non-profile artist "] }),
    candidate("collaborator", { artists: ["COLLABORATOR"] }),
    candidate("unrelated", { artists: ["Other"] }),
  ];
  assert.deepEqual(ids(selectRecommendations(pool, 4, () => 0)), [
    "first",
    "unrelated",
  ]);
  const previous = { ...pool[0].result, reasons: [] };
  assert.deepEqual(ids(selectRecommendations(pool, 4, seeded(7), [previous])), [
    "unrelated",
  ]);
});

test("missing artists do not create a shared anonymous artist cap and gallery identity still prevents repeats", () => {
  const first = candidate("first", { artists: [] });
  const second = candidate("second", { artists: [" "] });
  assert.deepEqual(
    new Set(ids(selectRecommendations([first, first, second], 3, seeded(2)))),
    new Set(["first", "second"])
  );
  assert.deepEqual(
    ids(
      selectRecommendations([first, second], 2, seeded(2), [
        { ...first.result, reasons: [] },
      ])
    ),
    ["second"]
  );
});

test("explicit language editions share work identity only with matching artist sets and positive page counts", () => {
  const english = candidate("en", {
    title: "A Work [English]",
    artists: ["Alpha", "Beta"],
    pageCount: 24,
  }).result;
  const japanese = candidate("jp", {
    title: "A Work (Japanese)",
    artists: [" beta ", "ALPHA"],
    pageCount: 24,
  }).result;
  assert.equal(workKey(english), workKey(japanese));
  assert.equal(workKey(english), workKey({ ...japanese, source: "nhentai" }));
  assert.notEqual(workKey(english), workKey({ ...japanese, pageCount: 25 }));
  assert.notEqual(
    workKey(english),
    workKey({ ...japanese, artists: ["Alpha"] })
  );
  for (const pageCount of [undefined, 0, -1]) {
    assert.notEqual(
      workKey({ ...english, pageCount }),
      workKey({ ...japanese, pageCount })
    );
  }
  assert.notEqual(
    workKey({ ...english, artists: [] }),
    workKey({ ...japanese, artists: [] })
  );
});

test("unrelated similar titles, volumes and unspecified editions keep their own identity", () => {
  const original = candidate("original", {
    title: "A Work [English]",
    artists: ["Alpha"],
    pageCount: 24,
  }).result;
  for (const title of [
    "A Work",
    "A Work 2 [Japanese]",
    "A-Work [Japanese]",
    "a work [Japanese]",
    "A Work [Digital]",
    "A Work [English] [Translator]",
  ]) {
    assert.notEqual(
      workKey(original),
      workKey({ ...original, galleryId: title, title }),
      `should retain ${title}`
    );
  }
  const unsuffixed = { ...original, title: "A Work" };
  assert.notEqual(
    workKey(unsuffixed),
    workKey({ ...unsuffixed, galleryId: "different" }),
    "identical generic titles are not reliable work identity"
  );
  const unrelated = candidate("unrelated", {
    title: "A Work [Japanese]",
    artists: ["Beta"],
    pageCount: 24,
  });
  assert.deepEqual(
    new Set(
      ids(
        selectRecommendations(
          [{ ...candidate("original"), result: original }, unrelated],
          2,
          seeded(4)
        )
      )
    ),
    new Set(["original", "unrelated"])
  );
});

test("workKey merges explicit language editions carrying known edition qualifiers like [Decensored]", () => {
  const english = candidate("en", {
    title: "A Work [English]",
    artists: ["Alpha"],
    pageCount: 24,
  }).result;
  const decensored = candidate("dec", {
    title: "A Work [English] [Decensored]",
    artists: ["Alpha"],
    pageCount: 24,
  }).result;
  assert.equal(workKey(english), workKey(decensored));
});

test("tag precision favors focused matches over bloated kitchen-sink anthologies and respects global IDF & dislikes", () => {
  const focused = candidate(
    "focused",
    { tags: ["elf", "stockings", "vanilla", "romance"] },
    ["tag:elf", "tag:stockings"]
  );
  const anthology = candidate(
    "anthology",
    {
      tags: [
        "elf",
        "stockings",
        "a",
        "b",
        "c",
        "d",
        "e",
        "f",
        "g",
        "h",
        "i",
        "j",
        "k",
        "l",
        "m",
        "n",
        "o",
        "p",
      ],
    },
    ["tag:elf", "tag:stockings"]
  );
  const dismissed = candidate(
    "dismissed",
    { tags: ["elf", "stockings", "unwanted"], artists: ["Dismissed Artist"] },
    ["tag:elf", "tag:stockings"]
  );
  const weights = new Map([
    ["tag:elf", 5],
    ["tag:stockings", 5],
  ]);
  const globalTagCounts = new Map([
    ["tag:elf", 1200],
    ["tag:stockings", 40000],
  ]);
  rankCandidates([focused, anthology, dismissed], weights, "english", {
    globalTagCounts,
    dislikedTerms: { "artist:dismissed artist": 2, "tag:unwanted": 2 },
  });
  assert.ok(
    focused.score > anthology.score,
    "focused doujinshi should outrank bloated anthology"
  );
  assert.ok(
    focused.score > dismissed.score,
    "disliked artist/tag penalty should demote candidate"
  );
});

test("homogeneous language pools skip flat language bonus so relative score ratios stay intact", () => {
  const low = candidate("low", { language: "english" }, ["artist:small"]);
  const high = candidate("high", { language: "english" }, [
    "artist:large",
    "tag:elf",
  ]);
  rankCandidates(
    [low, high],
    new Map([
      ["artist:small", 1],
      ["artist:large", 8],
      ["tag:elf", 4],
    ]),
    "english"
  );
  // Without flat +1.5, low has only 1 + log2(2) = 2.0.
  assert.equal(low.score, 2);
  assert.ok(high.score > low.score * 2);
});

test("boilerplate tags do not inflate overlap penalty during selection", () => {
  const prior = {
    ...candidate("prior", {
      tags: ["sole female", "sole male", "mosaic censorship"],
    }).result,
    reasons: [],
  };
  const normal = candidate(
    "normal",
    { tags: ["sole female", "sole male", "mosaic censorship", "elf"] },
    ["tag:elf"]
  );
  const sparse = candidate("sparse", { tags: ["weird"] }, ["tag:weird"]);
  // Equal score: without boilerplate filtering, normal would be penalized 1/(1+3)=0.25 vs sparse 1.0.
  normal.score = 2;
  sparse.score = 2;
  assert.deepEqual(
    ids(selectRecommendations([normal, sparse], 1, () => 0.45, [prior])),
    ["normal"]
  );
});

test("selectBalancedRecommendations mixes artist/series anchors with tag picks", () => {
  const anchors = Array.from({ length: 6 }, (_, i) =>
    candidate(`anchor-${i}`, { artists: [`Anchor ${i}`] }, [
      `artist:anchor ${i}`,
    ])
  );
  const tagged = Array.from({ length: 10 }, (_, i) =>
    candidate(`tag-${i}`, { artists: [`Tagged ${i}`] }, ["tag:elf"])
  );
  for (const c of [...anchors, ...tagged]) c.score = 3;
  const picks = selectBalancedRecommendations(
    [...anchors, ...tagged],
    12,
    seeded(7)
  );
  assert.equal(picks.length, 12);
  const anchorCount = picks.filter((p) =>
    p.galleryId.startsWith("anchor-")
  ).length;
  assert.ok(
    anchorCount >= 4 && anchorCount < 12,
    `expected balanced anchor/tag mix, got ${anchorCount} anchors`
  );
});

test("a favourite tag outranks a one-off however common it is on Hitomi", () => {
  for (const count of [2_000, 10_000, 50_000]) {
    const favourite = candidate("favourite", { tags: ["favourite"] }, [
      "tag:favourite",
    ]);
    const oneOff = candidate("one-off", { tags: ["one-off"] }, ["tag:one-off"]);
    const rest = Array.from({ length: 98 }, (_, i) =>
      candidate(`rest-${i}`, { tags: [i < 24 ? "favourite" : `other ${i}`] })
    );
    rankCandidates(
      [favourite, oneOff, ...rest],
      new Map([
        ["tag:favourite", 100],
        ["tag:one-off", 1],
      ]),
      null,
      {
        tagEvidence: 200,
        globalTagCounts: new Map([["tag:favourite", count]]),
      }
    );
    assert.ok(favourite.score > oneOff.score, `${count} galleries`);
  }
});

test("a tag on male characters is not credited with a taste for it on female ones", () => {
  const tagged = (id: string, ns: string) =>
    candidate(id, { tags: ["glasses"], tagNamespaces: [ns] });
  const female = tagged("female", "female");
  const male = tagged("male", "male");
  rankCandidates(
    [female, male, candidate("plain", { tags: ["other"] })],
    new Map([["tag:female:glasses", 20]]),
    null,
    { tagEvidence: 25 }
  );
  assert.ok(female.score > 0);
  assert.ok(male.score <= 0);
});

test("the reasons a card shows start with what decided the pick", () => {
  const pick = candidate(
    "pick",
    { tags: ["everywhere", "elf"], artists: ["Fav"] },
    ["tag:everywhere", "tag:elf", "artist:fav"]
  );
  const others = Array.from({ length: 10 }, (_, i) =>
    candidate(`other-${i}`, { tags: ["everywhere"] })
  );
  rankCandidates(
    [pick, ...others],
    new Map([
      ["tag:everywhere", 10],
      ["tag:elf", 10],
      ["artist:fav", 1],
    ]),
    null
  );
  assert.deepEqual(pick.reasons, ["artist fav", "tag elf", "tag everywhere"]);
});

/**
 * A made-up user with twelve loved and twelve disliked tags among 160, whose
 * library was picked by that taste. Returns how many of twelve picks are in
 * the best quarter of the candidates; chance alone gives three.
 */
function goodPicks(seed: number, librarySize: number): number {
  const rng = seeded(seed);
  // The first draws of this generator are close for close seeds.
  for (let i = 0; i < 20; i++) rng();
  const usual = Array.from({ length: 160 }, (_, i) => 0.35 / (i + 1) ** 0.75);
  const order = Array.from({ length: 110 }, (_, i) => ({
    tag: i + 4,
    at: rng(),
  }))
    .toSorted((a, b) => a.at - b.at)
    .map(({ tag }) => tag);
  const taste = new Map(
    order.slice(0, 24).map((tag, i) => [tag, i < 12 ? 1 : -1])
  );
  const gallery = () => {
    const breadth = 0.5 + rng() * 1.8;
    return usual.flatMap((share, tag) =>
      rng() < Math.min(0.9, share * breadth) ? [tag] : []
    );
  };
  const worth = (tags: number[]) =>
    tags.reduce((sum, tag) => sum + (taste.get(tag) ?? 0), 0);
  const weights = new Map<string, number>();
  for (let owned = 0; owned < librarySize;) {
    const tags = gallery();
    if (rng() >= 1 / (1 + Math.exp(3 - 2 * worth(tags)))) continue;
    owned += 1;
    for (const tag of tags)
      weights.set(`tag:t${tag}`, (weights.get(`tag:t${tag}`) ?? 0) + 1);
  }
  const counts = new Map(
    [...weights.keys()].map((key) => [
      key,
      Math.round(usual[Number(key.slice(5))] * 700_000),
    ])
  );
  const galleries = Array.from({ length: 108 }, gallery);
  const pool = galleries.map((tags, i) => {
    const names = tags.map((tag) => `t${tag}`);
    return candidate(
      String(i),
      { tags: names },
      names.map((name) => `tag:${name}`).filter((key) => weights.has(key))
    );
  });
  rankCandidates(pool, weights, null, {
    tagEvidence: librarySize,
    globalTagCounts: counts,
  });
  const bar = galleries.map(worth).toSorted((a, b) => b - a)[27];
  return selectBalancedRecommendations(pool, 12, rng).filter(
    (pick) => worth(galleries[Number(pick.galleryId)]) >= bar
  ).length;
}

test("picks follow a known taste far better than chance, in small and large libraries", () => {
  for (const [librarySize, atLeast] of [
    [15, 5],
    [200, 7],
  ]) {
    const runs = Array.from({ length: 30 }, (_, seed) =>
      goodPicks(seed, librarySize)
    );
    const mean = runs.reduce((sum, picks) => sum + picks, 0) / runs.length;
    assert.ok(
      mean >= atLeast,
      `${librarySize} owned galleries: ${mean.toFixed(1)} good picks of 12`
    );
  }
});
