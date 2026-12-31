import { expect, test, type Page } from "@playwright/test";
import { authenticate } from "./auth";
import { recommendationSet } from "./fixtures";

// Gallery Detail opens faster: a mouse press on a gallery card (or on a
// variant selector) starts that gallery's detail request before the click
// lands, the opened modal reuses it, and the first preview page is warmed as
// soon as details arrive. Uses the harness's unified fixtures
// (web/test/e2e-server.ts): `artist:e2e-unified` returns "Unified Fixture
// Work" (Hitomi, also on nHentai) and "Unified Fixture Second" (Hitomi only).

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="30" height="40"><rect width="30" height="40" fill="#888"/></svg>`;
const previewUrl = (galleryId: string) => `/__e2e-preview/${galleryId}/1.svg`;
const coverUrl = (galleryId: string) => `/__e2e-preview/${galleryId}/cover.svg`;

/** Gallery details by id: Hitomi's first work has a preview reader, the second only a cover. */
function galleryFixture(source: string, galleryId: string) {
  return {
    source,
    galleryId,
    title:
      galleryId === "e2e-unified-2"
        ? "Unified Fixture Second"
        : "Unified Fixture Work",
    coverUrl: coverUrl(galleryId),
    language: "English",
    artists: ["Unified Fixture Artist"],
    tags: [],
    pageCount: 42,
    previewPages: galleryId === "e2e-unified-1" ? [previewUrl(galleryId)] : [],
    url: `https://example.test/${galleryId}`,
  };
}

/**
 * Serves gallery details from fixtures and records every detail request by
 * gallery id. Responses wait for `release()` while `hold` is set.
 */
async function routeGalleryDetails(page: Page) {
  const requested: string[] = [];
  let hold = false;
  const held: (() => void)[] = [];
  await page.route("**/api/doujin/gallery", async (route) => {
    const body = route.request().postDataJSON() as {
      source: string;
      idOrUrl: string;
    };
    requested.push(body.idOrUrl);
    if (hold) await new Promise<void>((resolve) => held.push(resolve));
    await route.fulfill({ json: galleryFixture(body.source, body.idOrUrl) });
  });
  await page.route("**/__e2e-preview/**", (route) =>
    route.fulfill({ body: SVG, contentType: "image/svg+xml" })
  );
  return {
    requested,
    holdResponses: () => {
      hold = true;
    },
    release: () => {
      hold = false;
      for (const resolve of held.splice(0)) resolve();
    },
  };
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({
      json: recommendationSet(),
    })
  );
  await authenticate(page);
});

async function searchUnifiedFixtures(page: Page) {
  await page.goto("/downloader?tab=search");
  await page
    .getByLabel("Search galleries", { exact: true })
    .fill("artist:e2e-unified");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.locator('p[role="status"]')).toHaveText(
    "2 galleries across sources"
  );
}

const card = (page: Page, title: string) =>
  page.getByRole("button", { name: `View details for ${title}`, exact: true });

test("pressing a gallery card starts the detail request the modal reuses", async ({
  page,
}) => {
  const details = await routeGalleryDetails(page);
  await searchUnifiedFixtures(page);
  details.holdResponses();

  await card(page, "Unified Fixture Second").hover();
  await page.mouse.down();
  // The request is underway while the button is still held down.
  await expect.poll(() => details.requested).toEqual(["e2e-unified-2"]);
  await page.mouse.up();

  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Loading gallery details…");
  details.release();
  await expect(dialog).toContainText("View on Hitomi.la");
  expect(details.requested).toEqual(["e2e-unified-2"]);

  // No preview reader: the hero cover loads eagerly at high priority.
  const cover = dialog.getByRole("img", {
    name: "Unified Fixture Second",
    exact: true,
  });
  await expect(cover).toHaveAttribute("src", coverUrl("e2e-unified-2"));
  await expect(cover).toHaveAttribute("fetchpriority", "high");
  await expect(cover).toHaveAttribute("loading", "eager");
});

test("the first preview page is warmed as soon as details arrive", async ({
  page,
}) => {
  const details = await routeGalleryDetails(page);
  // Hold the Gallery Detail chunk so the modal cannot render the reader itself.
  const heldChunks: (() => void)[] = [];
  await page.route("**/assets/GalleryDetailModal-*.js", async (route) => {
    await new Promise<void>((resolve) => heldChunks.push(resolve));
    await route.continue();
  });
  await searchUnifiedFixtures(page);

  const preview = page.waitForRequest((request) =>
    request.url().endsWith(previewUrl("e2e-unified-1"))
  );
  await card(page, "Unified Fixture Work").click();
  await preview;
  await expect(page.getByRole("dialog")).toHaveCount(0);

  for (const resolve of heldChunks.splice(0)) resolve();
  await page.unroute("**/assets/GalleryDetailModal-*.js");
  await expect(
    page.getByRole("img", { name: /^Page 1 of 1 from Unified Fixture Work/ })
  ).toBeVisible();
  expect(details.requested).toEqual(["e2e-unified-1"]);
});

test("pressing a variant selector starts that variant's detail request", async ({
  page,
}) => {
  const details = await routeGalleryDetails(page);
  await searchUnifiedFixtures(page);
  await card(page, "Unified Fixture Work").click();
  const group = page.getByRole("radiogroup", {
    name: "Available from",
    exact: true,
  });
  const nhentai = group.getByRole("radio").filter({ hasText: "nHentai" });
  await expect(nhentai).toBeVisible();
  details.holdResponses();

  await nhentai.hover();
  await page.mouse.down();
  await expect
    .poll(() => details.requested)
    .toEqual(["e2e-unified-1", "e2e-unified-nh-1"]);
  await page.mouse.up();

  details.release();
  await expect(nhentai).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("dialog")).toContainText("e2e-unified-nh-1");
  await expect(page.getByRole("dialog")).toContainText("View on nHentai");
  expect(details.requested).toEqual(["e2e-unified-1", "e2e-unified-nh-1"]);
});

test("selection-mode presses and touch drags do not prefetch details", async ({
  page,
}) => {
  const details = await routeGalleryDetails(page);
  await searchUnifiedFixtures(page);

  // A touch press may be the start of a scroll: it fetches nothing.
  const work = page.locator('[data-gallery-motion-id="hitomi:e2e-unified-1"]');
  await work
    .getByRole("button", {
      name: "View details for Unified Fixture Work",
      exact: true,
    })
    .dispatchEvent("pointerdown", {
      pointerType: "touch",
      isPrimary: true,
      button: 0,
    });

  // In selection mode a press selects; it fetches nothing either.
  await page
    .getByRole("button", { name: "Select galleries", exact: true })
    .click();
  await work
    .getByRole("button", { name: "Select Unified Fixture Work", exact: true })
    .hover();
  await page.mouse.down();
  await page.mouse.up();
  await expect(
    work.getByRole("button", {
      name: "Deselect Unified Fixture Work",
      exact: true,
    })
  ).toHaveAttribute("aria-pressed", "true");

  // Opening the other card's details is the first detail request.
  const second = page.locator(
    '[data-gallery-motion-id="hitomi:e2e-unified-2"]'
  );
  await second
    .getByRole("button", {
      name: "View details for Unified Fixture Second",
      exact: true,
    })
    .click();
  await expect(page.getByRole("dialog")).toContainText("View on Hitomi.la");
  expect(details.requested).toEqual(["e2e-unified-2"]);
});

test("E-Hentai shows the search result's artist and link while its preview loads", async ({
  page,
}, testInfo) => {
  const details = await routeGalleryDetails(page);
  details.holdResponses();
  const project = testInfo.project.name;
  await page.goto(`/downloader?source=ehentai&q=artist:e2e-ehentai-${project}`);
  await card(page, `E-Hentai fixture gallery ${project} 0`).click();
  const dialog = page.getByRole("dialog");
  try {
    await expect(
      dialog.getByRole("button", { name: "E-Hentai Fixture Artist" })
    ).toBeVisible();
    await expect(
      dialog.getByRole("link", { name: "View on E-Hentai" })
    ).toBeVisible();
  } finally {
    details.release();
  }
  await expect(dialog).toContainText("Unified Fixture Artist");
  await expect(dialog).not.toContainText("E-Hentai Fixture Artist");
  expect(details.requested).toHaveLength(1);
});
