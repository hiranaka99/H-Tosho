import { expect, test, type Page } from "@playwright/test";
import { candidatePreview, seriesDetail } from "./fixtures";
import { renderStamp } from "./renderStamp";
import { authenticate } from "./auth";

const cover = (name: string) => `/__test__/volume-cover.svg?name=${name}`;
const applied = [1, 2, 3, 4].map((number) => ({
  number,
  url: cover(`v${number}`),
}));
// Volumes 1–3 got new art; volume 4 is unchanged.
const latest = [
  { number: 1, url: cover("v1-new") },
  { number: 2, url: cover("v2-new") },
  { number: 3, url: cover("v3-new") },
  { number: 4, url: cover("v4") },
];

const svg = (content: string) => ({
  contentType: "image/svg+xml",
  body: `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900">${content}</svg>`,
});

/** Open Home's review of a MangaDex update to one series. */
async function openUpdateReview(
  page: Page,
  update: {
    id: number;
    name: string;
    changes: { field: string; summary: string }[];
    /** Volume covers applied last time, and the ones MangaDex has now. */
    applied: { number: number; url: string }[];
    latest: { number: number; url: string }[];
    /** The series cover saved with the match, when no pushed cover is known. */
    matchedCover?: string;
    /** The cover Kavita shows for the series; it has none when left out. */
    kavitaCover?: string;
    /** Keeps the provider's metadata waiting. */
    held?: Promise<void>;
  }
) {
  const { id, name, changes, held } = update;
  await page.route("**/__test__/volume-cover.svg?*", (route) => {
    const label = new URL(route.request().url()).searchParams.get("name");
    return route.fulfill(
      svg(
        `<rect width="600" height="900" fill="#395d65"/><text x="40" y="480" font-size="120" fill="#fff">${label}</text>`
      )
    );
  });
  await page.route("**/api/kavita/volumes/*/cover*", (route) =>
    route.fulfill(svg('<rect width="600" height="900" fill="#845943"/>'))
  );
  await page.route("**/api/kavita/status", (route) =>
    route.fulfill({ json: { configured: true, version: "0.9.0" } })
  );
  await page.route("**/api/home/matches", (route) =>
    route.fulfill({ json: { items: [], configured: true, scan: null } })
  );
  await page.route("**/api/home/updates", (route) =>
    route.fulfill({
      json: {
        configured: true,
        refresh: null,
        items: [
          {
            seriesId: id,
            name,
            libraryId: 7,
            libraryName: "Manga",
            cover: null,
            providerId: "mangadex",
            providerSeriesId: "abc",
            candidateTitle: name,
            candidateCoverUrl: cover("series"),
            score: 1,
            changes,
            detectedAt: "2026-12-01T09:00:00Z",
            checkedAt: "2026-12-01T09:00:00Z",
          },
        ],
      },
    })
  );
  await page.route(`**/api/series/${id}`, (route) =>
    route.fulfill({
      json: seriesDetail({
        series: { id, libraryId: 7, name, cover: update.kavitaCover },
        kavita: { summary: "Current summary" },
      }),
    })
  );
  await page.route(`**/api/series/${id}/applied-cover`, (route) =>
    route.fulfill({
      json: update.matchedCover
        ? {
            coverUrl: null,
            volumeCoverUrls: null,
            matched: {
              coverUrl: update.matchedCover,
              volumeCoverUrls: update.applied.map((c) => c.url),
            },
          }
        : {
            coverUrl: cover("series-old"),
            volumeCoverUrls: update.applied.map((c) => c.url),
            matched: null,
          },
    })
  );
  await page.route(
    `**/api/series/${id}/candidates/mangadex/abc`,
    async (route) => {
      await held;
      return route.fulfill({
        json: candidatePreview({
          providerId: "mangadex",
          providerSeriesId: "abc",
          title: name,
          coverUrl: cover("series"),
          volumeCovers: update.latest,
        }),
      });
    }
  );
  await authenticate(page);
  await page.goto("/");
  await page
    .getByRole("button", { name: `Review update: ${name}`, exact: true })
    .click();
  return page
    .getByRole("dialog")
    .getByRole("region", { name: "Volume covers" });
}

test("a provider update shows which volume covers changed beside Kavita's current ones", async ({
  page,
}) => {
  const preview = Promise.withResolvers<void>();
  const covers = Promise.withResolvers<void>();
  const volumeQueries: string[] = [];
  await page.route("**/api/series/11/volume-covers?*", async (route) => {
    volumeQueries.push(new URL(route.request().url()).search);
    await covers.promise;
    return route.fulfill({
      json: {
        volumes: [1, 2, 3, 4].map((number) => ({ id: 100 + number, number })),
        applied,
      },
    });
  });
  const volumes = await openUpdateReview(page, {
    id: 11,
    name: "Friend Girlfriend",
    changes: [
      { field: "cover", summary: "New cover" },
      { field: "volumeCovers", summary: "3 updated volume covers" },
    ],
    applied,
    latest,
    held: preview.promise,
  });
  // The cover request must start while the preview is still outstanding.
  await expect
    .poll(() => volumeQueries)
    .toEqual(["?providerId=mangadex&providerSeriesId=abc"]);
  preview.resolve();
  await expect(volumes.getByRole("status")).toBeVisible();
  const heading = page
    .getByRole("dialog")
    .getByRole("heading", { name: /Identify “Friend Girlfriend”/ });
  const before = await renderStamp(heading);
  covers.resolve();
  await expect(volumes.getByText("3 updated · 1 unchanged")).toBeVisible();
  expect(volumeQueries).toHaveLength(1);
  expect(await renderStamp(heading)).toBe(before);

  // The three changed volumes lead, each with Kavita's cover beside the new one.
  for (const number of [1, 2, 3]) {
    await expect(
      volumes.getByRole("img", {
        name: `Volume ${number} current cover`,
        exact: true,
      })
    ).toHaveAttribute("src", `/api/kavita/volumes/${100 + number}/cover`);
    await expect(
      volumes.getByRole("img", {
        name: `Volume ${number} proposed cover`,
        exact: true,
      })
    ).toHaveAttribute("src", cover(`v${number}-new`));
  }
  await expect(volumes.getByText("Updated", { exact: true })).toHaveCount(3);

  // The unchanged volume stays folded until asked for.
  const proposed4 = volumes.getByRole("img", {
    name: "Volume 4 proposed cover",
    exact: true,
  });
  await expect(proposed4).toBeHidden();
  await volumes.getByText("1 unchanged volume cover", { exact: true }).click();
  await expect(proposed4).toBeVisible();

  // Enlarging a volume cover opens it full size.
  await volumes
    .getByRole("button", {
      name: "Enlarge Volume 2 proposed cover",
      exact: true,
    })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Volume 2 proposed cover" })
  ).toBeVisible();
});

test("collapsed volume covers stay unmounted until opened, paginate long lists, and use versioned cover URLs", async ({
  page,
}) => {
  const volumeNumbers = Array.from({ length: 25 }, (_, i) => i + 1);
  const allCovers = volumeNumbers.map((number) => ({
    number,
    url: cover(`v${number}`),
  }));

  await page.route("**/api/series/12/volume-covers?*", (route) =>
    route.fulfill({
      json: {
        volumes: volumeNumbers.map((number) => ({ id: 200 + number, number })),
        applied: allCovers,
        coverVersion: "v-sync-42",
      },
    })
  );
  const volumes = await openUpdateReview(page, {
    id: 12,
    name: "Long Volume Series",
    changes: [{ field: "summary", summary: "Updated description" }],
    applied: allCovers,
    latest: allCovers,
  });
  await expect(volumes).toBeVisible();

  // Collapsed volume covers are NOT mounted in the DOM at all until opened.
  await expect(volumes.getByRole("listitem")).toHaveCount(0);

  // Expanding mounts only page 1 (20 pairs) with versioned Kavita cover URLs.
  await volumes
    .getByText("25 unchanged volume covers", { exact: true })
    .click();
  await expect(volumes.getByRole("listitem")).toHaveCount(20);
  await expect(
    volumes.getByRole("img", { name: "Volume 1 current cover", exact: true })
  ).toHaveAttribute("src", "/api/kavita/volumes/201/cover?v=v-sync-42");

  // Zooming opens the full-size dialog with the same versioned cover URL.
  await volumes
    .getByRole("button", {
      name: "Enlarge Volume 1 current cover",
      exact: true,
    })
    .click();
  const zoomDialog = page.getByRole("dialog", {
    name: "Volume 1 current cover",
  });
  await expect(zoomDialog).toBeVisible();
  await expect(zoomDialog.getByRole("img")).toHaveAttribute(
    "src",
    "/api/kavita/volumes/201/cover?v=v-sync-42"
  );
  await page.keyboard.press("Escape");

  // Paging to page 2 shows the remaining 5 pairs (Volumes 21-25).
  await volumes.getByRole("button", { name: /Next/ }).click();
  await expect(volumes.getByRole("listitem")).toHaveCount(5);
  await expect(
    volumes.getByRole("img", { name: "Volume 25 current cover", exact: true })
  ).toBeVisible();
});

for (const { title, matchedCover, volumeCovers, kavitaCover, replace } of [
  {
    title: "a description update leaves the provider's unchanged cover alone",
    matchedCover: cover("series"),
    volumeCovers: applied,
    kavitaCover: cover("kavita"),
    replace: false,
  },
  {
    title: "a new series cover is proposed when no pushed cover is known",
    matchedCover: cover("series-old"),
    volumeCovers: applied,
    kavitaCover: cover("kavita"),
    replace: true,
  },
  {
    title: "a new volume cover is proposed when no pushed cover is known",
    matchedCover: cover("series"),
    volumeCovers: latest,
    kavitaCover: cover("kavita"),
    replace: true,
  },
  {
    title: "an unchanged cover is proposed when Kavita has none",
    matchedCover: cover("series"),
    volumeCovers: applied,
    kavitaCover: undefined,
    replace: true,
  },
])
  test(title, async ({ page }) => {
    await page.route("**/api/series/13/volume-covers?*", (route) =>
      route.fulfill({
        json: {
          volumes: applied.map(({ number }) => ({ id: 300 + number, number })),
          applied,
        },
      })
    );
    await openUpdateReview(page, {
      id: 13,
      name: "Old Match",
      changes: [{ field: "summary", summary: "New description" }],
      applied,
      latest: volumeCovers,
      matchedCover,
      kavitaCover,
    });
    const dialog = page.getByRole("dialog");
    await expect(
      dialog.getByRole("checkbox", { name: "Replace cover" })
    ).toBeChecked({ checked: replace });
    const unchanged = dialog.getByText(
      "The provider’s cover has not changed since the last apply."
    );
    await expect(unchanged).toBeVisible({ visible: !replace });
    // Kavita may show another cover, so nothing claims this one was applied.
    await expect(dialog.getByText(/already applied/)).toHaveCount(0);
  });
