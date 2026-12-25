import assert from "node:assert/strict";
import { test } from "node:test";
import type { DoujinSource } from "../src/lib/api/doujin.js";
import {
  switchProviderSearch,
  translateSearch,
} from "../src/lib/searchTranslation.js";
import { buildTagSearchFragment } from "../src/lib/utils.js";

/** The search carries over exactly, with nothing to review. */
function translatesCleanly(
  from: DoujinSource,
  to: DoujinSource,
  input: string,
  query: string
) {
  assert.deepEqual(translateSearch(input, from, to), {
    query,
    sort: "default",
    issues: [],
  });
}

test("E-Hentai artist and tag links preserve quoted values", () => {
  assert.equal(
    buildTagSearchFragment("mana", "artist", "ehentai"),
    'artist:"mana"'
  );
  assert.equal(
    buildTagSearchFragment("two words", "artist", "ehentai"),
    'artist:"two words"'
  );
  assert.equal(
    buildTagSearchFragment("big breasts", "female", "ehentai"),
    'female:"big breasts"'
  );
  assert.equal(buildTagSearchFragment("keyword", null, "ehentai"), "keyword");
  assert.equal(buildTagSearchFragment("  ", "artist", "ehentai"), "");
});

test("switching to E-Hentai quotes artist names and multi-word shared filters", () => {
  translatesCleanly(
    "hitomi",
    "ehentai",
    "artist:mana -group:other_circle",
    'artist:"mana$" -group:"other circle$"'
  );
});

test("language filters and exclusions stay single Hitomi terms", () => {
  for (const from of ["nhentai", "ehentai"] as const) {
    translatesCleanly(
      from,
      "hitomi",
      'language:"brazilian portuguese" -language:"chinese traditional"',
      "language:brazilian_portuguese -language:chinese_traditional"
    );
  }
});

test("switching to E-Hentai flags exact filters whose value cannot be preserved", () => {
  const translated = translateSearch(
    'artist:"coin$box" -group:"ink \\"crew\\""',
    "nhentai",
    "ehentai"
  );
  assert.equal(translated.query, "");
  assert.equal(translated.issues.length, 2);
});

test("Hitomi shared fields translate to quoted nHentai fields without quoting ordinary keywords", () => {
  assert.deepEqual(
    translateSearch(
      "portrait artist:sample_name -group:other_group language:japanese",
      "hitomi",
      "nhentai",
      "popular-week"
    ),
    {
      query:
        'portrait artist:"sample name" -group:"other group" language:"japanese"',
      sort: "popular-week",
      issues: [],
    }
  );
});

test("nHentai plural namespaces, spaces and exclusions become valid Hitomi terms", () => {
  translatesCleanly(
    "nhentai",
    "hitomi",
    'artists:"Sample Name" -groups:"Other Group" parodies:Example characters:"A B" languages:english categories:manga',
    "artist:sample_name -group:other_group series:example character:a_b language:english type:manga"
  );
});

test("apostrophes are part of names and do not consume subsequent filters", () => {
  const translated = translateSearch(
    'artist:"O’Brien" -group:"O\'Neil" language:japanese',
    "nhentai",
    "hitomi"
  );
  assert.equal(
    translated.query,
    "artist:o’brien -group:o'neil language:japanese"
  );
  assert.deepEqual(translated.issues, []);
});

test("smart double quotes and exclusion dashes normalize while translating", () => {
  assert.equal(
    translateSearch(
      "artists:“Sample Name” —group:“Other Group”",
      "nhentai",
      "hitomi"
    ).query,
    "artist:sample_name -group:other_group"
  );
});

test("gender scopes retain the excluded tag and explain the difference", () => {
  const translated = translateSearch(
    "-female:full_color male:sample tag:digital",
    "hitomi",
    "nhentai"
  );
  assert.equal(
    translated.query,
    '-tag:"full color" tag:"sample" tag:"digital"'
  );
  assert.equal(translated.issues.length, 2);
  assert.match(translated.issues[0], /without gender scope/);
});

test("nHentai tag filters never guess a Hitomi gender", () => {
  const translated = translateSearch(
    'tag:"landscape" -tags:"full color"',
    "nhentai",
    "hitomi"
  );
  assert.equal(translated.query, "landscape -full -color");
  assert.equal(translated.issues.length, 1);
  assert.match(translated.issues[0], /scope and exact phrase/);
});

test("exact phrases and title fields require review instead of pretending to be exact", () => {
  const translated = translateSearch(
    '"exact phrase" -title:"other phrase"',
    "nhentai",
    "hitomi"
  );
  assert.equal(translated.query, "exact phrase -other -phrase");
  assert.equal(translated.issues.length, 2);
});

test("numeric, date and unknown fields are reported instead of becoming bogus Hitomi fields", () => {
  const translated = translateSearch(
    "artist:sample pages:>20 favorites:>=100 uploaded:<7d unknown:value",
    "nhentai",
    "hitomi"
  );
  assert.equal(translated.query, "artist:sample");
  assert.equal(translated.issues.length, 4);
});

test("unsupported gallery types and catalog-specific IDs are never guessed", () => {
  assert.equal(
    translateSearch(
      "artist:sample -type:imageset type:anime",
      "hitomi",
      "nhentai"
    ).issues.length,
    2
  );
  for (const value of [
    "12345",
    "# 12345",
    "https://nhentai.net/g/12345/",
    "https://hitomi.la/doujinshi/example-12345.html",
    "/galleries/12345.html",
  ]) {
    const result = translateSearch(value, "hitomi", "nhentai");
    assert.equal(result.query, "");
    assert.match(result.issues[0], /cannot be transferred/);
  }
});

test("Hitomi OR is reported as a semantic change", () => {
  const translated = translateSearch(
    "artist:one OR artist:two -group:other",
    "hitomi",
    "nhentai"
  );
  assert.equal(translated.query, 'artist:"one" artist:"two" -group:"other"');
  assert.match(translated.issues[0], /OR/);
});

test("a sort command typed into a Hitomi query is reported, and the menu's sort is kept", () => {
  const translated = translateSearch(
    "artist:sample orderby:popular orderbykey:week",
    "hitomi",
    "nhentai",
    "popular-month"
  );
  assert.equal(translated.query, 'artist:"sample"');
  assert.equal(translated.sort, "popular-month");
  assert.deepEqual(translated.issues, [
    "orderby:popular is unsupported by nHentai and was left out.",
    "orderbykey:week is unsupported by nHentai and was left out.",
  ]);
});

test("sorts without an exact equivalent reset explicitly instead of guessing a popularity period", () => {
  for (const sort of ["popular-year", "date-published", "random"] as const) {
    const translated = translateSearch(
      "artist:sample",
      "hitomi",
      "nhentai",
      sort
    );
    assert.equal(translated.sort, "default");
    assert.match(translated.issues[0], /reset to newest/);
  }
  const translated = translateSearch(
    "artist:sample",
    "nhentai",
    "hitomi",
    "popular"
  );
  assert.equal(translated.sort, "default");
  assert.equal(
    translated.issues[0],
    "Hitomi.la has no matching “Popular — all time” sort. Sorting was reset to newest."
  );
});

test("a sort both providers offer carries over, including the monthly ranking", () => {
  for (const [from, to] of [
    ["hitomi", "nhentai"],
    ["nhentai", "hitomi"],
  ] as const) {
    const { sort, issues } = translateSearch(
      "artist:sample",
      from,
      to,
      "popular-month"
    );
    assert.deepEqual({ sort, issues }, { sort: "popular-month", issues: [] });
  }
});

test("E-Hentai, which has no popularity order, resets a popularity sort", () => {
  const translated = translateSearch(
    "artist:sample",
    "nhentai",
    "ehentai",
    "popular-week"
  );
  assert.equal(translated.sort, "default");
  assert.deepEqual(translated.issues, [
    "E-Hentai has no matching “Popular — this week” sort. Sorting was reset to newest.",
  ]);
});

test("empty input stays empty and implicit English remains a provider default", () => {
  translatesCleanly("hitomi", "nhentai", "  ", "");
  assert.equal(
    translateSearch("artist:sample", "hitomi", "nhentai").query,
    'artist:"sample"'
  );
});

test("escaped quotes are retained for nHentai and unrepresentable Hitomi values are reported", () => {
  assert.equal(
    translateSearch('artist:sample_"name"', "hitomi", "nhentai").query,
    'artist:"sample \\"name\\""'
  );
  const translated = translateSearch(
    'artist:"Sample \\"Name\\""',
    "nhentai",
    "hitomi"
  );
  assert.equal(translated.query, "");
  assert.match(translated.issues[0], /cannot represent/);
});

test("unfinished quotes are not silently considered a safe search", () => {
  assert.match(
    translateSearch('artist:"unfinished name', "nhentai", "hitomi").issues[0],
    /unfinished/
  );
});

test("literal phrase text never turns into Hitomi operators or changes the language", () => {
  const translated = translateSearch(
    '"language:japanese" "or" "-excluded" artist:sample',
    "nhentai",
    "hitomi"
  );
  assert.equal(translated.query, "artist:sample");
  assert.equal(translated.issues.length, 4);
});

test("all languages is reported rather than converted to a nonexistent nHentai language", () => {
  const translated = translateSearch(
    "artist:sample language:all",
    "hitomi",
    "nhentai"
  );
  assert.equal(translated.query, 'artist:"sample"');
  assert.match(translated.issues[0], /all-languages/);
});

test("a committed compatible query automatically searches the target", () => {
  const current = {
    query: " artist:sample_name ",
    searchKey: "artist:sample_name",
    sort: "popular-week" as const,
  };
  const result = switchProviderSearch(current, "hitomi", "nhentai");
  assert.deepEqual(result.search, {
    query: 'artist:"sample name"',
    searchKey: 'artist:"sample name"',
    sort: "popular-week",
  });
});

test("unsaved drafts translate but do not start a new search", () => {
  const result = switchProviderSearch(
    { query: "artist:new_name", searchKey: "artist:old_name", sort: "default" },
    "hitomi",
    "nhentai"
  );
  assert.equal(result.search.query, 'artist:"new name"');
  assert.equal(result.search.searchKey, null);
});

test("a lossy translation waits for review, and switching back translates what is left", () => {
  const query = 'artists:"Sample Name" pages:>20';
  const forward = switchProviderSearch(
    { query, searchKey: query, sort: "popular" },
    "nhentai",
    "hitomi"
  );
  assert.equal(forward.search.searchKey, null);
  assert.equal(forward.issues.length, 2);
  assert.deepEqual(switchProviderSearch(forward.search, "hitomi", "nhentai"), {
    search: { query: 'artist:"sample name"', searchKey: null, sort: "default" },
    issues: [],
  });
});

test("Hitomi files a parody under series, which is the shared parody filter", () => {
  translatesCleanly(
    "hitomi",
    "nhentai",
    "series:clockfin -series:amber_post",
    'parody:"clockfin" -parody:"amber post"'
  );
  translatesCleanly(
    "nhentai",
    "hitomi",
    'parody:"Amber Post"',
    "series:amber_post"
  );
  translatesCleanly(
    "hitomi",
    "ehentai",
    "series:clockfin",
    'parody:"clockfin$"'
  );
  // E-Hentai reads `series` as another name for its parody tags.
  translatesCleanly("ehentai", "hitomi", "series:clockfin", "series:clockfin");
  translatesCleanly(
    "ehentai",
    "nhentai",
    'parody:"clockfin"',
    'parody:"clockfin"'
  );
});

test("a gender tag of several words stays one E-Hentai tag", () => {
  translatesCleanly(
    "hitomi",
    "ehentai",
    "female:big_breasts -male:dark_skin female:catgirl",
    'female:"big breasts$" -male:"dark skin$" female:"catgirl$"'
  );
});

test("E-Hentai's exact-tag mark is not copied into another Doujin Provider's query", () => {
  translatesCleanly(
    "ehentai",
    "hitomi",
    'artist:"some one$" character:sakura$ group:"a circle"$',
    "artist:some_one character:sakura group:a_circle"
  );
  assert.equal(
    translateSearch(
      'artist:"some one$" female:"big breasts$"',
      "ehentai",
      "nhentai"
    ).query,
    'artist:"some one" tag:"big breasts"'
  );
  // An underscore stands for a space on E-Hentai, as on Hitomi.
  assert.equal(
    translateSearch("artist:some_one$", "ehentai", "nhentai").query,
    'artist:"some one"'
  );
});

test("an E-Hentai wildcard is reported, not searched for as text", () => {
  const translated = translateSearch(
    "artist:some* keyword",
    "ehentai",
    "hitomi"
  );
  assert.equal(translated.query, "keyword");
  assert.equal(translated.issues.length, 1);
  assert.match(translated.issues[0], /wildcard/);
});

test("E-Hentai marks alternatives with a tilde, and reads the word or as a keyword", () => {
  const toNhentai = translateSearch(
    "~artist:one ~artist:two",
    "ehentai",
    "nhentai"
  );
  assert.equal(toNhentai.query, 'artist:"one" artist:"two"');
  assert.deepEqual(toNhentai.issues, [
    "nHentai has no equivalent for OR. The translated terms require all matches.",
  ]);
  const toHitomi = translateSearch(
    "~artist:one ~artist:two",
    "ehentai",
    "hitomi"
  );
  assert.equal(toHitomi.query, "artist:one artist:two");
  assert.equal(toHitomi.issues.length, 1);
  assert.match(toHitomi.issues[0], /OR/);

  translatesCleanly("ehentai", "nhentai", "cat or dog", "cat or dog");
  const literal = translateSearch("cat or dog", "ehentai", "hitomi");
  assert.equal(literal.query, "cat dog");
  assert.equal(literal.issues.length, 1);
  assert.match(literal.issues[0], /would become an operator/);
});

test("a note about what the target lacks names the destination Doujin Provider", () => {
  const either = translateSearch(
    "artist:one or artist:two",
    "hitomi",
    "ehentai"
  );
  assert.equal(either.query, 'artist:"one$" artist:"two$"');
  assert.equal(either.issues.length, 1);
  assert.match(either.issues[0], /OR/);
  assert.match(either.issues[0], /E-Hentai/);
  assert.doesNotMatch(either.issues[0], /nHentai/);
});

test("an exact phrase stays exact between Doujin Providers that both have one", () => {
  translatesCleanly(
    "nhentai",
    "ehentai",
    '"exact phrase" -"left out" other',
    '"exact phrase" -"left out" other'
  );
  translatesCleanly(
    "ehentai",
    "nhentai",
    '"exact phrase" "single" other',
    '"exact phrase" single other'
  );
});
