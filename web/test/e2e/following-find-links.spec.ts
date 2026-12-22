import { expect } from "@playwright/test";
import { test } from "./webApp";
import { downloaderSettings } from "./fixtures";

type Find = { source: string; galleryId: string; url: string; title: string };

test.afterEach(async ({ page }, testInfo) => {
  const cleanup = await page.request.delete(
    `/api/__test/find-links/${testInfo.project.name}`
  );
  expect(cleanup.ok()).toBeTruthy();
});

test("downloading a find from the Following tab sends the find's own gallery link, for every provider", async ({
  page,
}, testInfo) => {
  await page.goto("/");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
  const seeded = await page.request.post(
    `/api/__test/find-links/${testInfo.project.name}`
  );
  expect(seeded.ok()).toBeTruthy();
  const finds = (await seeded.json()) as Find[];
  expect(finds.map((find) => find.source)).toEqual([
    "hitomi",
    "nhentai",
    "ehentai",
  ]);

  // Downloads stay in the browser: the request body is what's under test.
  const sent: { source: string; galleryId: string; url?: string }[] = [];
  await page.route("**/api/settings/downloader", (route) =>
    route.fulfill({
      json: downloaderSettings(),
    })
  );
  await page.route("**/api/downloads/duplicates", (route) =>
    route.fulfill({ json: { reports: [], warnings: [] } })
  );
  await page.route("**/api/downloads/library-matches", (route) =>
    route.fulfill({ json: { reports: [], warnings: [] } })
  );
  await page.route("**/api/downloads", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    sent.push(route.request().postDataJSON());
    await route.fulfill({
      status: 201,
      json: { id: 900 + sent.length, status: "queued" },
    });
  });

  await page.goto("/downloader?tab=watched");
  for (const find of finds) {
    await page
      .getByRole("button", { name: `Download ${find.title}`, exact: true })
      .click();
    await expect.poll(() => sent.length).toBe(finds.indexOf(find) + 1);
  }

  expect(
    sent.map(({ source, galleryId, url }) => ({ source, galleryId, url }))
  ).toEqual(
    finds.map(({ source, galleryId, url }) => ({ source, galleryId, url }))
  );
  // The ExHentai find keeps its own site, whatever site the account selects.
  expect(new URL(sent.at(-1)!.url!).hostname).toBe("exhentai.org");
});
