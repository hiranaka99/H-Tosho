import { expect, test } from "@playwright/test";
import { seriesDetail } from "./fixtures";

function candidatePreview(
  providerId: string,
  providerSeriesId: string,
  title: string,
  summary: string
) {
  return {
    providerId,
    providerSeriesId,
    title,
    summary,
    genres: ["Comedy"],
    tags: ["Slice of Life"],
    artists: ["Artist A"],
    writers: ["Writer A"],
    coverUrl: `/__test__/cover.svg?id=${providerSeriesId}`,
    volumeCovers:
      providerId === "mangadex"
        ? [{ number: 1, url: `/__test__/cover.svg?id=${providerSeriesId}-v1` }]
        : [],
    titleOptions: [title],
    titleChoices: {
      options: [title],
      defaultTitle: title,
      editionLabel: null,
      notice: null,
      plainTitleChosen: false,
    },
  };
}

test("Review Queue prefetches the next series and steps without duplicate fetches", async ({
  page,
}) => {
  const counts = new Map<string, number>();
  const hit = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);

  await page.route("**/__test__/cover.svg*", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="180"><rect width="120" height="180" fill="#395d65"/></svg>`,
    })
  );
  await page.route("**/api/kavita/series/*/cover*", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="180"><rect width="120" height="180" fill="#845943"/></svg>`,
    })
  );
  await page.route("**/api/kavita/status", (route) =>
    route.fulfill({ json: { configured: true, version: "0.9.0" } })
  );
  await page.route("**/api/kavita/libraries", (route) =>
    route.fulfill({ json: [{ id: 7, name: "Manga" }] })
  );
  await page.route("**/api/series/low-confidence/count", (route) =>
    route.fulfill({ json: { count: 2, threshold: 0.8 } })
  );
  await page.route("**/api/series/needs-review", (route) =>
    route.fulfill({
      json: [
        {
          id: 21,
          libraryId: 7,
          libraryName: "Manga",
          name: "First Review Series",
          bookCount: 1,
          pageCount: 120,
          cover: "/api/kavita/series/21/cover?v=1",
          status: "matched",
          providerId: "anilist",
          providerSeriesId: "al-21",
          matchScore: 0.65,
          confirmed: false,
          lastSyncedAt: null,
          artists: ["Artist One"],
          tags: [],
        },
        {
          id: 22,
          libraryId: 7,
          libraryName: "Manga",
          name: "Second Review Series",
          bookCount: 2,
          pageCount: 240,
          cover: "/api/kavita/series/22/cover?v=1",
          status: "matched",
          providerId: "mangadex",
          providerSeriesId: "md-22",
          matchScore: 0.72,
          confirmed: false,
          lastSyncedAt: null,
          artists: ["Artist Two"],
          tags: [],
        },
      ],
    })
  );
  await page.route("**/api/series/21", (route) => {
    hit("series:21");
    return route.fulfill({
      json: seriesDetail({
        series: { id: 21, libraryId: 7, name: "First Review Series" },
        kavita: { summary: "Current summary 21" },
        match: {
          kavitaSeriesId: 21,
          status: "matched",
          providerId: "anilist",
          providerSeriesId: "al-21",
          matchScore: 0.65,
          confirmed: false,
        },
      }),
    });
  });
  await page.route("**/api/series/22", (route) => {
    hit("series:22");
    return route.fulfill({
      json: seriesDetail({
        series: { id: 22, libraryId: 7, name: "Second Review Series" },
        kavita: { summary: "Current summary 22" },
        match: {
          kavitaSeriesId: 22,
          status: "matched",
          providerId: "mangadex",
          providerSeriesId: "md-22",
          matchScore: 0.72,
          confirmed: false,
        },
      }),
    });
  });
  await page.route("**/api/series/*/field-locks", (route) => {
    const id =
      route
        .request()
        .url()
        .match(/\/series\/(\d+)\//)?.[1] ?? "";
    hit(`field-policy:${id}`);
    return route.fulfill({
      json: {
        seriesId: Number(id),
        lockedFields: [],
        revision: 1,
        updatedAt: null,
      },
    });
  });
  await page.route("**/api/series/*/applied-cover", (route) => {
    const id =
      route
        .request()
        .url()
        .match(/\/series\/(\d+)\//)?.[1] ?? "";
    hit(`applied-cover:${id}`);
    return route.fulfill({ json: { coverUrl: null, volumeCoverUrls: null } });
  });
  await page.route("**/api/series/21/candidates/anilist/al-21", (route) => {
    hit("preview:21");
    return route.fulfill({
      json: candidatePreview(
        "anilist",
        "al-21",
        "First Review Series",
        "Proposed summary 21"
      ),
    });
  });
  await page.route("**/api/series/22/candidates/mangadex/md-22", (route) => {
    hit("preview:22");
    return route.fulfill({
      json: candidatePreview(
        "mangadex",
        "md-22",
        "Second Review Series",
        "Proposed summary 22"
      ),
    });
  });
  await page.route("**/api/series/22/volume-covers?*", (route) => {
    hit("volume-covers:22");
    return route.fulfill({
      json: { volumes: [{ id: 2201, number: 1 }], applied: null },
    });
  });

  await page.goto("/libraries/review");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  await page
    .getByRole("button", { name: "Review metadata for First Review Series" })
    .click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Proposed summary 21")).toBeVisible();

  // Next item in the queue is prefetched while reviewing the first item.
  await expect
    .poll(() => ({
      series: counts.get("series:22") ?? 0,
      policy: counts.get("field-policy:22") ?? 0,
      applied: counts.get("applied-cover:22") ?? 0,
      preview: counts.get("preview:22") ?? 0,
      volumes: counts.get("volume-covers:22") ?? 0,
    }))
    .toEqual({
      series: 1,
      policy: 1,
      applied: 1,
      preview: 1,
      volumes: 1,
    });

  // Stepping to Next uses the prefetched cache without duplicate requests.
  await dialog.getByRole("button", { name: "Skip to next" }).click();
  await expect(dialog.getByText("Proposed summary 22")).toBeVisible();
  await expect(dialog.getByText("1 cover")).toBeVisible();
  expect(counts.get("series:22")).toBe(1);
  expect(counts.get("field-policy:22")).toBe(1);
  expect(counts.get("applied-cover:22")).toBe(1);
  expect(counts.get("preview:22")).toBe(1);
  expect(counts.get("volume-covers:22")).toBe(1);
});

test("hovering a shelf card and candidate row prefetches metadata without duplicate fetches", async ({
  page,
}) => {
  const counts = new Map<string, number>();
  const hit = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);

  await page.route("**/__test__/cover.svg*", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="180"><rect width="120" height="180" fill="#395d65"/></svg>`,
    })
  );
  await page.route("**/api/kavita/status", (route) =>
    route.fulfill({ json: { configured: true, version: "0.9.0" } })
  );
  await page.route("**/api/kavita/libraries", (route) =>
    route.fulfill({ json: [{ id: 7, name: "Manga" }] })
  );
  await page.route("**/api/kavita/libraries/7/series", (route) =>
    route.fulfill({
      json: [
        {
          id: 31,
          name: "Unmatched Shelf Series",
          bookCount: 1,
          pageCount: 100,
          cover: null,
          status: "unmatched",
          providerId: null,
          providerSeriesId: null,
          matchScore: null,
          confirmed: false,
          lastSyncedAt: null,
          dateAdded: null,
          errorMessage: null,
          artists: [],
          tags: [],
        },
      ],
    })
  );
  await page.route("**/api/series/31", (route) => {
    hit("series:31");
    return route.fulfill({
      json: seriesDetail({
        series: { id: 31, libraryId: 7, name: "Unmatched Shelf Series" },
        kavita: { summary: "Current summary 31" },
      }),
    });
  });
  await page.route("**/api/series/31/field-locks", (route) => {
    hit("field-policy:31");
    return route.fulfill({
      json: { seriesId: 31, lockedFields: [], revision: 1, updatedAt: null },
    });
  });
  await page.route("**/api/series/31/applied-cover", (route) =>
    route.fulfill({ json: { coverUrl: null, volumeCoverUrls: null } })
  );
  await page.route("**/api/series/31/identify", (route) =>
    route.fulfill({
      json: {
        matched: true,
        searchedProviders: ["anilist"],
        candidates: [
          {
            providerId: "anilist",
            providerSeriesId: "al-31",
            title: "Matched Candidate 31",
            type: "MANGA",
            score: 0.94,
          },
        ],
        best: {
          providerId: "anilist",
          providerSeriesId: "al-31",
          title: "Matched Candidate 31",
          type: "MANGA",
          score: 0.94,
        },
        errors: {},
      },
    })
  );
  await page.route("**/api/series/31/candidates/anilist/al-31", (route) => {
    hit("preview:31");
    return route.fulfill({
      json: candidatePreview(
        "anilist",
        "al-31",
        "Matched Candidate 31",
        "Proposed summary 31"
      ),
    });
  });

  await page.goto("/libraries/7");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  const cardButton = page.getByRole("button", {
    name: "Identify Unmatched Shelf Series",
    exact: true,
  });
  await expect(cardButton).toBeVisible();
  await cardButton.hover();

  await expect
    .poll(() => ({
      series: counts.get("series:31") ?? 0,
      policy: counts.get("field-policy:31") ?? 0,
    }))
    .toEqual({ series: 1, policy: 1 });

  await cardButton.click();
  const dialog = page.getByRole("dialog");
  const candidateButton = dialog.getByRole("button", {
    name: /Matched Candidate 31/,
  });
  await expect(candidateButton).toBeVisible();
  await page.mouse.move(0, 0);
  await candidateButton.hover();

  await expect.poll(() => counts.get("preview:31") ?? 0).toBe(1);

  await candidateButton.click();
  await expect(dialog.getByText("Proposed summary 31")).toBeVisible();
  expect(counts.get("series:31")).toBe(1);
  expect(counts.get("field-policy:31")).toBe(1);
  expect(counts.get("preview:31")).toBe(1);
});

test("manual provider URL opens comparison in one round-trip and restores Load button focus on Back", async ({
  page,
}) => {
  let candidateFetches = 0;

  await page.route("**/__test__/cover.svg*", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="180"><rect width="120" height="180" fill="#395d65"/></svg>`,
    })
  );
  await page.route("**/api/kavita/status", (route) =>
    route.fulfill({ json: { configured: true, version: "0.9.0" } })
  );
  await page.route("**/api/kavita/libraries", (route) =>
    route.fulfill({ json: [{ id: 7, name: "Manga" }] })
  );
  await page.route("**/api/kavita/libraries/7/series", (route) =>
    route.fulfill({
      json: [
        {
          id: 41,
          name: "Manual URL Series",
          bookCount: 1,
          pageCount: 90,
          cover: null,
          status: "unmatched",
          providerId: null,
          providerSeriesId: null,
          matchScore: null,
          confirmed: false,
          lastSyncedAt: null,
          dateAdded: null,
          errorMessage: null,
          artists: [],
          tags: [],
        },
      ],
    })
  );
  await page.route("**/api/series/41", (route) =>
    route.fulfill({
      json: seriesDetail({
        series: { id: 41, libraryId: 7, name: "Manual URL Series" },
        kavita: { summary: "Current manual summary" },
      }),
    })
  );
  await page.route("**/api/series/41/field-locks", (route) =>
    route.fulfill({
      json: { seriesId: 41, lockedFields: [], revision: 1, updatedAt: null },
    })
  );
  await page.route("**/api/series/41/applied-cover", (route) =>
    route.fulfill({ json: { coverUrl: null, volumeCoverUrls: null } })
  );
  await page.route("**/api/series/41/identify", (route) =>
    route.fulfill({
      json: {
        matched: false,
        searchedProviders: ["anilist"],
        candidates: [],
        best: null,
        errors: {},
      },
    })
  );
  await page.route("**/api/series/41/candidates/**", (route) => {
    candidateFetches++;
    return route.fulfill({
      json: candidatePreview(
        "anilist",
        "67890",
        "Manual URL Target",
        "Unexpected second fetch"
      ),
    });
  });
  await page.route("**/api/series/41/manual-match", (route) =>
    route.fulfill({
      json: {
        candidate: {
          providerId: "anilist",
          providerSeriesId: "67890",
          title: "Manual URL Target",
          type: "MANGA",
          score: 0.98,
        },
        preview: candidatePreview(
          "anilist",
          "67890",
          "Manual URL Target",
          "Single round-trip manual preview"
        ),
      },
    })
  );

  await page.goto("/libraries/7");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  await page
    .getByRole("button", { name: "Identify Manual URL Series", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("Use a provider URL", { exact: true }).click();
  await dialog
    .getByLabel("MangaDex, MyAnimeList, or AniList series URL")
    .fill("https://anilist.co/manga/67890/Manual-URL-Target");
  await dialog.getByRole("button", { name: "Load", exact: true }).click();

  await expect(
    dialog.getByText("Single round-trip manual preview")
  ).toBeVisible();
  expect(candidateFetches).toBe(0);

  await dialog.getByRole("button", { name: "Back to matches" }).click();
  await expect(
    dialog.getByRole("button", { name: "Load", exact: true })
  ).toBeFocused();
});
