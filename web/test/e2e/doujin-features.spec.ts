import { expect, test } from "@playwright/test";
import { recommendationSet } from "./fixtures";
import path from "node:path";
import { startApp } from "../../../server/test/helpers/startApp";

test.describe.configure({ mode: "serial" });

test("after account creation, ask once about adult content and remember changes in Sources", async ({
  page,
}, testInfo) => {
  // The shared browser server already has an account. Only this test needs
  // a fresh installation, with no scheduled work or download workers.
  const app = await startApp(testInfo.outputPath("data"), path.resolve("dist"));
  try {
    const galleryRequests: string[] = [];
    page.on("request", (request) => {
      const pathname = new URL(request.url()).pathname;
      if (
        /^\/api\/(doujin|watched-searches|downloads|recommendations|settings\/(downloader|ehentai))\b/.test(
          pathname
        )
      )
        galleryRequests.push(pathname);
    });
    await page.route("**/api/recommendations", (route) =>
      route.fulfill({ json: recommendationSet() })
    );
    await page.route("**/api/home/matches", (route) =>
      route.fulfill({ json: { items: [], configured: true, scan: null } })
    );
    await page.route("**/api/home/updates", (route) =>
      route.fulfill({
        json: {
          items: [
            {
              seriesId: 31,
              name: "Autumn letters",
              libraryId: 7,
              libraryName: "Manga",
              cover: null,
              providerId: "anilist",
              providerSeriesId: "autumn",
              candidateTitle: "Autumn letters",
              candidateCoverUrl: null,
              score: 0.97,
              changes: [
                { field: "status", summary: "Status: Ongoing → Completed" },
              ],
              detectedAt: "2026-11-15T09:00:00Z",
              checkedAt: "2026-11-15T09:00:00Z",
            },
          ],
          configured: true,
          refresh: null,
        },
      })
    );
    await page.goto(app.origin + "/settings?tab=sources");
    await page.getByLabel("Username", { exact: true }).fill("reader");
    await page.getByLabel("Password", { exact: true }).fill("example password");
    await page.getByLabel("Confirm password").fill("example password");
    await page.getByRole("button", { name: "Create account" }).click();
    const question = page.getByRole("heading", {
      name: "Use doujinshi features?",
    });
    await expect(question).toBeVisible();
    await expect(page.getByText(/adult content/)).toBeVisible();
    await page.getByRole("button", { name: "Keep off" }).click();
    const toggle = page.getByRole("switch", { name: "Doujinshi features" });
    await expect(toggle).toBeVisible();
    await expect(toggle).not.toBeChecked();
    await page.reload();
    await expect(toggle).toBeVisible();
    await expect(toggle).not.toBeChecked();
    await expect(question).toBeHidden();
    const downloads = page.getByRole("tab", { name: "Downloads" });
    const discover = page.locator(
      'nav[aria-label="Primary navigation"] a[href="/downloader"]'
    );
    const sources = page.locator("#ehentai-account, #nhentai");
    await expect(downloads).toHaveCount(0);
    await expect(sources).toHaveCount(0);
    await expect(discover).toHaveCount(0);
    await page.goto(app.origin + "/");
    await expect(
      page.getByRole("heading", { name: /Matches to review/ })
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: /Provider updates/ })
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: /Recent activity/ })
    ).toBeVisible();
    const galleries = page.getByRole("heading", {
      name: /New in Following|Recommended galleries/,
    });
    await expect(galleries).toHaveCount(0);
    await expect(page.locator('main a[href^="/downloader"]')).toHaveCount(0);
    await page.goto(app.origin + "/downloader?tab=watched");
    await expect(
      page.getByRole("heading", { name: "Doujinshi features are off" })
    ).toBeVisible();
    const settings = page.getByRole("link", {
      name: "Open doujinshi settings",
    });
    await expect(settings).toHaveAttribute(
      "href",
      "/settings?tab=sources#doujin-features"
    );
    await settings.click();
    await expect(toggle).toBeInViewport();
    expect(galleryRequests).toEqual([]);
    await toggle.click();
    await expect(toggle).toBeChecked();
    await expect(discover).toHaveCount(1);
    await expect(downloads).toBeVisible();
    await expect(sources).toHaveCount(2);
    await page.goto(app.origin + "/");
    await expect(galleries).toHaveCount(2);
    await page.goto(app.origin + "/settings?tab=sources");
    await page.reload();
    await expect(toggle).toBeChecked();
    const key = page.locator("#nhentai-api-key");
    await key.fill("unsaved example");
    await expect(
      page.getByText("Unsaved changes", { exact: true })
    ).toBeVisible();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(downloads).toHaveCount(0);
    await expect(sources).toHaveCount(0);
    await expect(discover).toHaveCount(0);
    await expect(
      page.getByText("Unsaved changes", { exact: true })
    ).toBeHidden();
    await toggle.click();
    await expect(key).toHaveValue("unsaved example");
  } finally {
    await app.stop();
  }
});
