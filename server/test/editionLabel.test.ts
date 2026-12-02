import assert from "node:assert/strict";
import { test } from "node:test";
import { labelProviderTitle } from "../src/services/unifiedTitle.js";

const cases: Array<{
  name: string;
  currentTitle: string;
  providerTitle: string;
  /** The series' current Kavita tags (from the Doujin Provider). */
  tags?: string[];
  expected: ReturnType<typeof labelProviderTitle>;
}> = [
  {
    name: "keeps a parenthesised label exactly as written, at the end",
    currentTitle:
      "Chijo Monogatari Henshitsusha (Onna) Shutsubotsu Chuu (decensored)",
    providerTitle: "Chijo Monogatari Henshitsusha (Onna) Shutsubotsu Chuu",
    expected: {
      kind: "labelled",
      title:
        "Chijo Monogatari Henshitsusha (Onna) Shutsubotsu Chuu (decensored)",
      label: "(decensored)",
    },
  },
  {
    name: "keeps a square-bracket label moved from the middle to the end",
    currentTitle: "[Circle] Old Name [Uncensored] [English]",
    providerTitle: "New Name",
    expected: {
      kind: "labelled",
      title: "New Name [Uncensored]",
      label: "[Uncensored]",
    },
  },
  {
    name: "keeps a separated Version suffix with its dash",
    currentTitle: "Old Name - Decensored Version",
    providerTitle: "New Name",
    expected: {
      kind: "labelled",
      title: "New Name - Decensored Version",
      label: "- Decensored Version",
    },
  },
  {
    name: "keeps Edition, Release and 'by …' forms verbatim",
    currentTitle: "Old Name [Decensored by Team X]",
    providerTitle: "New Name",
    expected: {
      kind: "labelled",
      title: "New Name [Decensored by Team X]",
      label: "[Decensored by Team X]",
    },
  },
  {
    name: "keeps a censored label too",
    currentTitle: "Old Name 【Censored Edition】",
    providerTitle: "New Name",
    expected: {
      kind: "labelled",
      title: "New Name 【Censored Edition】",
      label: "【Censored Edition】",
    },
  },
  {
    name: "keeps every label of the same edition in order",
    currentTitle: "Old Name (Decensored) [Uncensored Release]",
    providerTitle: "New Name",
    expected: {
      kind: "labelled",
      title: "New Name (Decensored) [Uncensored Release]",
      label: "(Decensored) [Uncensored Release]",
    },
  },
  {
    name: "keeps a full-width parenthesised label exactly as written",
    currentTitle: "Old Name （Decensored）",
    providerTitle: "New Name",
    expected: {
      kind: "labelled",
      title: "New Name （Decensored）",
      label: "（Decensored）",
    },
  },
  {
    name: "keeps a label written in full-width letters exactly as written",
    currentTitle: "Old Name ［Ｕｎｃｅｎｓｏｒｅｄ］ [English]",
    providerTitle: "New Name",
    expected: {
      kind: "labelled",
      title: "New Name ［Ｕｎｃｅｎｓｏｒｅｄ］",
      label: "［Ｕｎｃｅｎｓｏｒｅｄ］",
    },
  },
  {
    name: "keeps a full-width separated suffix exactly as written",
    currentTitle: "Old Name　－　Decensored Version",
    providerTitle: "New Name",
    expected: {
      kind: "labelled",
      title: "New Name －　Decensored Version",
      label: "－　Decensored Version",
    },
  },
  {
    name: "sees a full-width label in the provider title",
    currentTitle: "Old Name (Decensored)",
    providerTitle: "New Name （Uncensored）",
    expected: {
      kind: "unlabelled",
      title: "New Name （Uncensored）",
      reason: "provider-labelled",
    },
  },
  {
    name: "trims the provider title before appending",
    currentTitle: "Old Name (Uncensored)",
    providerTitle: "  New Name ",
    expected: {
      kind: "labelled",
      title: "New Name (Uncensored)",
      label: "(Uncensored)",
    },
  },
  {
    name: "is idempotent when the current title is already the labelled provider title",
    currentTitle: "New Name (decensored)",
    providerTitle: "New Name",
    expected: {
      kind: "labelled",
      title: "New Name (decensored)",
      label: "(decensored)",
    },
  },
  {
    name: "does not add a second label when the provider title has one",
    currentTitle: "Old Name (Decensored)",
    providerTitle: "New Name [Uncensored]",
    expected: {
      kind: "unlabelled",
      title: "New Name [Uncensored]",
      reason: "provider-labelled",
    },
  },
  {
    name: "keeps no label when the current title's labels conflict",
    currentTitle: "Old Name [Censored] (Decensored)",
    providerTitle: "New Name",
    expected: {
      kind: "unlabelled",
      title: "New Name",
      reason: "conflicting-labels",
    },
  },
  {
    name: "adds nothing when the current title has no label",
    currentTitle: "Old Name [English]",
    providerTitle: "New Name",
    expected: { kind: "unlabelled", title: "New Name", reason: "no-label" },
  },
  {
    name: "ignores a bare censorship word that is part of the title",
    currentTitle: "Uncensored Love",
    providerTitle: "New Name",
    expected: { kind: "unlabelled", title: "New Name", reason: "no-label" },
  },
  {
    name: "does not treat colorized, rewrite, language or event labels as Edition Labels",
    currentTitle: "(C97) Old Name [Colorized] [Rewrite] [English] [DL Edition]",
    providerTitle: "New Name",
    expected: { kind: "unlabelled", title: "New Name", reason: "no-label" },
  },
  {
    name: "adds (Decensored) from a decensored tag when the title has no label",
    currentTitle: "Old Name [English]",
    providerTitle: "New Name",
    tags: ["Big Breasts", "decensored"],
    expected: {
      kind: "labelled",
      title: "New Name (Decensored)",
      label: "(Decensored)",
    },
  },
  {
    name: "adds (Uncensored) from an uncensored tag",
    currentTitle: "Old Name",
    providerTitle: "New Name",
    tags: ["Uncensored"],
    expected: {
      kind: "labelled",
      title: "New Name (Uncensored)",
      label: "(Uncensored)",
    },
  },
  {
    name: "reads the E-Hentai other: tag forms",
    currentTitle: "Old Name",
    providerTitle: "New Name",
    tags: ["other:uncensored"],
    expected: {
      kind: "labelled",
      title: "New Name (Uncensored)",
      label: "(Uncensored)",
    },
  },
  {
    name: "prefers (Decensored) when tags say both decensored and uncensored",
    currentTitle: "Old Name",
    providerTitle: "New Name",
    tags: ["other:uncensored", "other:decensored"],
    expected: {
      kind: "labelled",
      title: "New Name (Decensored)",
      label: "(Decensored)",
    },
  },
  {
    name: "adds nothing for censored tags",
    currentTitle: "Old Name",
    providerTitle: "New Name",
    tags: ["censored", "other:mosaic censorship", "bar_censorship"],
    expected: { kind: "unlabelled", title: "New Name", reason: "no-label" },
  },
  {
    name: "adds nothing when the tags conflict",
    currentTitle: "Old Name",
    providerTitle: "New Name",
    tags: ["decensored", "mosaic censorship"],
    expected: { kind: "unlabelled", title: "New Name", reason: "no-label" },
  },
  {
    name: "keeps the title's label over a tag-derived one",
    currentTitle: "Old Name [Censored]",
    providerTitle: "New Name",
    tags: ["uncensored"],
    expected: {
      kind: "labelled",
      title: "New Name [Censored]",
      label: "[Censored]",
    },
  },
  {
    name: "adds no tag-derived label next to the title's own",
    currentTitle: "Old Name (decensored)",
    providerTitle: "New Name",
    tags: ["decensored"],
    expected: {
      kind: "labelled",
      title: "New Name (decensored)",
      label: "(decensored)",
    },
  },
  {
    name: "adds no tag-derived label when the provider title has one",
    currentTitle: "Old Name",
    providerTitle: "New Name [Uncensored]",
    tags: ["decensored"],
    expected: {
      kind: "unlabelled",
      title: "New Name [Uncensored]",
      reason: "provider-labelled",
    },
  },
  {
    name: "adds no tag-derived label when the title's labels conflict",
    currentTitle: "Old Name [Censored] (Decensored)",
    providerTitle: "New Name",
    tags: ["decensored"],
    expected: {
      kind: "unlabelled",
      title: "New Name",
      reason: "conflicting-labels",
    },
  },
];

for (const { name, currentTitle, providerTitle, tags, expected } of cases) {
  test(`Edition Label: ${name}`, () => {
    assert.deepEqual(
      labelProviderTitle({ currentTitle, providerTitle, tags }),
      expected
    );
  });
}
