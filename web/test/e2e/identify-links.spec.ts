import { expect, test } from "@playwright/test";
import { seriesDetail } from "./fixtures";

test("Identify proposes the new match's link beside the series' other links", async ({
  page,
}) => {
  const match = {
    status: "matched",
    providerId: "anilist",
    providerSeriesId: "7",
    matchScore: 0.98,
    confirmed: true,
  } as const;
  const metadata = {
    providerId: "anilist",
    providerSeriesId: "7",
    title: "Moonlit Courier",
    genres: [],
    tags: [],
    artists: [],
    writers: [],
    url: "https://provider.test/old",
  };
  const replies = {
    "kavita/status": { configured: true, version: "0.9.0" },
    "kavita/libraries": [{ id: 7, name: "Manga" }],
    "kavita/libraries/7/series": [
      {
        id: 95,
        name: "Moonlit Courier",
        bookCount: 1,
        pageCount: 100,
        cover: null,
        lastSyncedAt: null,
        dateAdded: null,
        errorMessage: null,
        artists: [],
        tags: [],
        ...match,
      },
    ],
    "series/95": seriesDetail({
      series: { id: 95, libraryId: 7, name: "Moonlit Courier" },
      kavita: {
        webLinks: "https://provider.test/old,https://shop.test/courier",
      },
      match: { kavitaSeriesId: 95, ...match },
      metadata,
    }),
    "series/95/field-locks": { lockedFields: [], revision: 1 },
    "series/95/applied-cover": { coverUrl: null, volumeCoverUrls: null },
    "series/95/candidates/anilist/7": {
      ...metadata,
      url: "https://provider.test/new",
      titleChoices: {
        options: ["Moonlit Courier"],
        defaultTitle: "Moonlit Courier",
        editionLabel: null,
        notice: null,
        plainTitleChosen: false,
      },
    },
  };
  await Promise.all(
    Object.entries(replies).map(([path, json]) =>
      page.route(`**/api/${path}`, (route) => route.fulfill({ json }))
    )
  );

  await page.goto("/libraries/7");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page
    .getByRole("button", {
      name: "Review metadata for Moonlit Courier",
      exact: true,
    })
    .click();

  const links = page
    .getByRole("dialog")
    .getByRole("region", { name: "Field changes" })
    .getByRole("link");
  await expect(links).toHaveText([
    "https://provider.test/old",
    "https://shop.test/courier",
    "https://provider.test/new",
    "https://shop.test/courier",
  ]);
});
