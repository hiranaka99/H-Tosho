import { expect, test } from "@playwright/test";
import { seriesDetail } from "./fixtures";
import { renderStamp } from "./renderStamp";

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

test("a provider update shows which volume covers changed beside Kavita's current ones", async ({
  page,
}) => {
  await page.route("**/__test__/volume-cover.svg?*", (route) => {
    const name = new URL(route.request().url()).searchParams.get("name");
    return route.fulfill({
      contentType: "image/svg+xml",
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900"><rect width="600" height="900" fill="#395d65"/><text x="40" y="480" font-size="120" fill="#fff">${name}</text></svg>`,
    });
  });
  await page.route("**/api/kavita/volumes/*/cover", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900"><rect width="600" height="900" fill="#845943"/></svg>`,
    })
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
            seriesId: 11,
            name: "Friend Girlfriend",
            libraryId: 7,
            libraryName: "Manga",
            cover: null,
            providerId: "mangadex",
            providerSeriesId: "abc",
            candidateTitle: "Friend Girlfriend",
            candidateCoverUrl: cover("series"),
            score: 1,
            changes: [
              { field: "cover", summary: "New cover" },
              { field: "volumeCovers", summary: "3 updated volume covers" },
            ],
            detectedAt: "2026-12-01T09:00:00Z",
            checkedAt: "2026-12-01T09:00:00Z",
          },
        ],
      },
    })
  );
  await page.route("**/api/series/11", (route) =>
    route.fulfill({
      json: seriesDetail({
        series: { id: 11, libraryId: 7, name: "Friend Girlfriend" },
        kavita: { summary: "Current summary" },
      }),
    })
  );
  await page.route("**/api/series/11/applied-cover", (route) =>
    route.fulfill({
      json: {
        coverUrl: cover("series-old"),
        volumeCoverUrls: applied.map((c) => c.url),
      },
    })
  );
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
  await page.route(
    "**/api/series/11/candidates/mangadex/abc",
    async (route) => {
      await preview.promise;
      return route.fulfill({
        json: {
          providerId: "mangadex",
          providerSeriesId: "abc",
          title: "Friend Girlfriend",
          summary: "Current summary",
          genres: [],
          tags: [],
          artists: [],
          writers: [],
          coverUrl: cover("series"),
          volumeCovers: latest,
          titleOptions: ["Friend Girlfriend"],
          titleChoices: {
            options: ["Friend Girlfriend"],
            defaultTitle: "Friend Girlfriend",
            editionLabel: null,
            notice: null,
            plainTitleChosen: false,
          },
        },
      });
    }
  );

  await page.goto("/");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  await page
    .getByRole("button", {
      name: "Review update: Friend Girlfriend",
      exact: true,
    })
    .click();
  // The cover request must start while the preview is still outstanding.
  await expect
    .poll(() => volumeQueries)
    .toEqual(["?providerId=mangadex&providerSeriesId=abc"]);
  preview.resolve();
  const volumes = page
    .getByRole("dialog")
    .getByRole("region", { name: "Volume covers" });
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

  await page.route("**/__test__/volume-cover.svg?*", (route) => {
    const name = new URL(route.request().url()).searchParams.get("name");
    return route.fulfill({
      contentType: "image/svg+xml",
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900"><rect width="600" height="900" fill="#395d65"/><text x="40" y="480" font-size="120" fill="#fff">${name}</text></svg>`,
    });
  });
  await page.route("**/api/kavita/volumes/*/cover*", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900"><rect width="600" height="900" fill="#845943"/></svg>`,
    })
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
            seriesId: 12,
            name: "Long Volume Series",
            libraryId: 7,
            libraryName: "Manga",
            cover: null,
            providerId: "mangadex",
            providerSeriesId: "long-md",
            candidateTitle: "Long Volume Series",
            candidateCoverUrl: cover("series"),
            score: 1,
            changes: [{ field: "summary", summary: "Updated description" }],
            detectedAt: "2026-12-01T09:00:00Z",
            checkedAt: "2026-12-01T09:00:00Z",
          },
        ],
      },
    })
  );
  await page.route("**/api/series/12", (route) =>
    route.fulfill({
      json: seriesDetail({
        series: { id: 12, libraryId: 7, name: "Long Volume Series" },
        kavita: { summary: "Old summary" },
      }),
    })
  );
  await page.route("**/api/series/12/applied-cover", (route) =>
    route.fulfill({
      json: {
        coverUrl: cover("series"),
        volumeCoverUrls: allCovers.map((c) => c.url),
      },
    })
  );
  await page.route("**/api/series/12/volume-covers?*", (route) =>
    route.fulfill({
      json: {
        volumes: volumeNumbers.map((number) => ({ id: 200 + number, number })),
        applied: allCovers,
        coverVersion: "v-sync-42",
      },
    })
  );
  await page.route("**/api/series/12/candidates/mangadex/long-md", (route) =>
    route.fulfill({
      json: {
        providerId: "mangadex",
        providerSeriesId: "long-md",
        title: "Long Volume Series",
        summary: "New summary",
        genres: [],
        tags: [],
        artists: [],
        writers: [],
        coverUrl: cover("series"),
        volumeCovers: allCovers,
        titleOptions: ["Long Volume Series"],
        titleChoices: {
          options: ["Long Volume Series"],
          defaultTitle: "Long Volume Series",
          editionLabel: null,
          notice: null,
          plainTitleChosen: false,
        },
      },
    })
  );

  await page.goto("/");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  await page
    .getByRole("button", {
      name: "Review update: Long Volume Series",
      exact: true,
    })
    .click();
  const volumes = page
    .getByRole("dialog")
    .getByRole("region", { name: "Volume covers" });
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
