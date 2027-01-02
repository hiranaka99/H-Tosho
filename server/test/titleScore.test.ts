import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AUTO_MATCH_THRESHOLD,
  compareTitles,
  levenshtein,
  titleScore,
  titleSearchParts,
} from "../src/match/normalize.js";

/** Both directions, since either side can carry the marker or the longer title. */
function scores(one: string, other: string): number[] {
  return [titleScore(one, other), titleScore(other, one)];
}

function parts(one: string, other: string): string {
  return compareTitles(one, other).partNumbers;
}

describe("title scores for real title pairs", () => {
  const SAME: [string, string][] = [
    // Titles made of, or containing, a number or a marker word.
    ["No. 6", "No. 6"],
    ["No. 6", "NO.6"],
    ["No. 6 Vol. 2", "No. 6"],
    ["Step 1: Love Lesson", "Step 1: Love Lesson"],
    ["Step 1: Love Lesson", "Step 1 - Love Lesson"],
    ["DEEP3", "DEEP3"],
    ["DEEP3 Vol. 2", "DEEP3"],
    ["The 100", "The 100"],
    ["Area 51", "Area 51"],
    ["20th Century Boys", "20th Century Boys"],
    ["[Oshi no Ko]", "Oshi no Ko"],
    ["The", "The"],
    ["!!", "!!"],
    ["Vol. 3", "Vol. 3"],
    // Markers a folder name adds after the title.
    ["Berserk Vol. 3", "Berserk"],
    ["Berserk Vol. 3", "Berserk Vol. 12"],
    ["Berserk vol.03", "Berserk"],
    ["Berserk, Volume 3", "Berserk"],
    ["Berserk (Vol. 3)", "Berserk"],
    ["Berserk Vol. 3 (Digital) [Group]", "Berserk"],
    ["Berserk Vol. 1-3", "Berserk"],
    ["Berserk Vol. 3 Ch. 21.5", "Berserk"],
    ["Berserk Chapter 12", "Berserk"],
    ["Berserk Episode 12", "Berserk"],
    ["Berserk Ep. 12", "Berserk"],
    ["Berserk Issue 5", "Berserk"],
    ["Berserk #5", "Berserk"],
    ["Berserk 03", "Berserk"],
    ["Berserk (12)", "Berserk"],
    ["Berserk Part 2", "Berserk"],
    ["マメバスvol.3", "マメバス"],
    // The same part, however it is written.
    ["JoJo's Bizarre Adventure Part 4", "JoJo's Bizarre Adventure Part 4"],
    ["JoJo's Bizarre Adventure Part 04", "JoJo's Bizarre Adventure (Part 4)"],
    ["JoJo's Bizarre Adventure Part 4 Vol. 2", "JoJo's Bizarre Adventure 4"],
  ];
  for (const [one, other] of SAME)
    it(`${one} = ${other}`, () => {
      assert.deepEqual(scores(one, other), [1, 1]);
    });

  const DIFFERENT: [string, string][] = [
    ["JoJo's Bizarre Adventure Part 4", "JoJo's Bizarre Adventure Part 7"],
    ["JoJo's Bizarre Adventure (Part 4)", "JoJo's Bizarre Adventure Part 7"],
    ["JoJo's Bizarre Adventure 4", "JoJo's Bizarre Adventure Part 7"],
    [
      "JoJo's Bizarre Adventure Part 4",
      "JoJo's Bizarre Adventure Part 7: Steel Ball Run",
    ],
    ["Step 1: Love Lesson", "Step 2: Love Lesson"],
    ["Area 51", "Area 88"],
    ["Attack on Titan", "Attack on Titan: Before the Fall"],
    ["Hunter x Hunter", "Hunter Hunter"],
  ];
  for (const [one, other] of DIFFERENT)
    it(`${one} is clearly below exact against ${other}`, () => {
      for (const score of scores(one, other))
        assert.ok(score > 0 && score <= 0.92, String(score));
    });

  const NOT_WORTH_SUGGESTING: [string, string][] = [
    ["Berserk", "Berserk of Gluttony"],
    ["Monster", "Monster Musume"],
    ["Step 1: Love Lesson", "St"],
    ["DEEP3", "DE"],
    ["No. 6", "No. 5"],
  ];
  for (const [one, other] of NOT_WORTH_SUGGESTING)
    it(`${one} does not match ${other}`, () => {
      for (const score of scores(one, other))
        assert.ok(score < AUTO_MATCH_THRESHOLD, String(score));
    });

  it("scores a contained title by how much of the longer title it covers", () => {
    const [gluttony] = scores("Berserk", "Berserk of Gluttony");
    const [musume] = scores("Monster", "Monster Musume");
    const [most] = scores(
      "Berserk of Gluttony",
      "Berserk of Gluttony Anthology"
    );
    assert.ok(gluttony > 0.3 && gluttony < musume, `${gluttony} ${musume}`);
    assert.ok(musume < 0.6 && musume < most, `${musume} ${most}`);
    // The whole title before its subtitle is worth suggesting, never exact.
    const [subtitle] = scores("Frieren", "Frieren: Beyond Journey's End");
    assert.ok(subtitle >= AUTO_MATCH_THRESHOLD && subtitle < 0.92);
  });

  it("prefers the same part over another one when both have a subtitle", () => {
    const folder = "JoJo's Bizarre Adventure Part 4";
    assert.ok(
      titleScore(
        folder,
        "JoJo's Bizarre Adventure Part 4: Diamond Is Unbreakable"
      ) > titleScore(folder, "JoJo's Bizarre Adventure Part 7: Steel Ball Run")
    );
  });

  it("tells whether both titles name the same part", () => {
    assert.equal(parts("JoJo Part 4", "JoJo Part 7"), "different");
    assert.equal(parts("JoJo Part 4", "JoJo 04"), "same");
    assert.equal(parts("JoJo Part 4", "JoJo"), "one-sided");
    assert.equal(parts("Berserk Vol. 3", "Berserk Vol. 4"), "none");
  });
});

describe("title normalization helpers", () => {
  it("levenshtein computes exact edit distances across edge cases", () => {
    const cases: [string, string, number][] = [
      ["", "", 0],
      ["", "abc", 3],
      ["abc", "", 3],
      ["same-prefix-alpha-tail", "same-prefix-beta-tail", 4],
      ["abc", "axcy", 2],
      ["cafe\u0301", "café", 2],
      ["kimetsu no yaiba", "kimetsu yaiba", 3],
      ["short title", "the short title volume 3", 13],
    ];
    for (const [a, b, expected] of cases) {
      assert.equal(
        levenshtein(a, b),
        expected,
        `levenshtein mismatch for (${a}, ${b})`
      );
      assert.equal(
        levenshtein(b, a),
        expected,
        `levenshtein symmetry mismatch for (${b}, ${a})`
      );
    }
  });

  it("splits compound names into search parts", () => {
    assert.deepEqual(titleSearchParts("Aizome - Fill With LOVE"), [
      "Aizome",
      "Fill With LOVE",
    ]);
    assert.deepEqual(titleSearchParts("Title: Subtitle"), [
      "Title",
      "Subtitle",
    ]);
    assert.deepEqual(titleSearchParts("Houkai Kazoku | Dysfunctional Family"), [
      "Houkai Kazoku",
      "Dysfunctional Family",
    ]);
    assert.deepEqual(titleSearchParts("Plain Title"), []);
    assert.deepEqual(titleSearchParts("Naruto"), []);
    // Short parts are dropped; the list is capped at three.
    assert.deepEqual(titleSearchParts("x - Aizome"), ["Aizome"]);
    assert.deepEqual(titleSearchParts("Alpha - Beta - Gamma - Delta"), [
      "Alpha",
      "Beta",
      "Gamma",
    ]);
  });

  it("scores a title by its own letters, whatever the script", () => {
    for (const title of [
      "琥珀の郵便局",
      "ソラギツネ",
      "주황빛 우체국",
      "Янтарный почтальон",
      "琥珀郵局",
    ])
      assert.equal(titleScore(title, title), 1, title);
    // Width and composed forms of the same letters are one title.
    assert.equal(titleScore("ﾏﾒﾊﾞｽ", "マメバス"), 1);
    assert.equal(titleScore("琥珀の郵便局　第２巻", "琥珀の郵便局 第2巻"), 1);
    assert.equal(titleScore("琥珀の郵便局 Vol. 3", "琥珀の郵便局"), 1);
    for (const [one, other] of [
      ["琥珀の郵便局", "青空時計"],
      ["ソラギツネ", "マメバス"],
      ["주황빛 우체국", "푸른 시계탑"],
    ])
      assert.ok(
        titleScore(one, other) < AUTO_MATCH_THRESHOLD,
        `${one} / ${other}: ${titleScore(one, other)}`
      );
    // Latin titles compare as before.
    assert.equal(titleScore("Café Story Vol. 2", "Cafe Story (12)"), 1);
    assert.equal(titleScore("The Girl's Story!", "girls story"), 1);
  });
});
