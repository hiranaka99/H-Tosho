import { expect, test, type Page } from "@playwright/test";
import { holdChunk, saveData } from "./chunks";
import { downloaderSettings, recommendationSet } from "./fixtures";

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({ json: recommendationSet() })
  );
  await page.route("**/api/settings/downloader", (route) =>
    route.fulfill({ json: downloaderSettings() })
  );
});

test("pointing at the Downloads tab fetches it ahead of the click, and a skeleton holds its place until it arrives", async ({
  page,
}) => {
  // Data Saver skips the idle warm-up, so only pointing at the tab fetches it.
  await page.addInitScript(saveData);
  const manager = await holdChunk(page, "DownloadManager");
  await signIn(page);
  await page.goto("/downloader?tab=search");
  const downloads = page.getByRole("tab", { name: "Downloads", exact: true });
  await expect(downloads).toBeVisible();
  expect(manager.requests()).toBe(0);

  await downloads.focus();
  await expect.poll(() => manager.requests()).toBe(1);

  await downloads.click();
  await expect(downloads).toHaveAttribute("aria-selected", "true");
  const panel = page.getByRole("tabpanel");
  await expect(
    panel.getByRole("status", { name: "Loading downloads" })
  ).toBeVisible();

  manager.release();
  await expect(
    panel.getByRole("radiogroup", { name: "Show downloads" })
  ).toBeVisible();
  expect(manager.requests()).toBe(1);
});

test("once Discover settles, Gallery Detail and the Download Manager are fetched in idle time", async ({
  page,
}) => {
  const details = await holdChunk(page, "GalleryDetailModal");
  const manager = await holdChunk(page, "DownloadManager");
  await signIn(page);
  await page.goto("/downloader?tab=search");
  await expect(
    page.getByRole("tab", { name: "Downloads", exact: true })
  ).toBeVisible();

  await expect.poll(() => details.requests(), { timeout: 10_000 }).toBe(1);
  await expect.poll(() => manager.requests(), { timeout: 10_000 }).toBe(1);
  details.release();
  manager.release();
});
