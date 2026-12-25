import { expect, test, type Page } from "@playwright/test";
import { authenticate } from "./auth";

async function signIn(page: Page) {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({
      json: {
        date: "2026-11-25",
        generatedAt: "2026-11-25T00:00:00Z",
        mode: "popular",
        profile: { artists: [], tags: [], series: [], language: null },
        items: [],
        repeatedCount: 0,
        degradedReason: null,
        ownedKeys: [],
        dismissedKeys: [],
      },
    })
  );
  await authenticate(page);
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
}

/** The status of an installation that could move to v4.3.0. */
const updateStatus = (installMode: string, dataDirectory: string) => ({
  currentVersion: "4.2.0",
  nodeVersion: "22.22.0",
  installMode,
  repo: "hiranaka99/H-Tosho",
  checkedAt: "2026-11-25T12:00:00Z",
  checkError: null,
  updateAvailable: true,
  latestRelease: {
    version: "4.3.0",
    tagName: "v4.3.0",
    name: "v4.3.0",
    publishedAt: "2026-11-25T10:00:00Z",
    htmlUrl: "https://github.com/hiranaka99/H-Tosho/releases/tag/v4.3.0",
    notes: "Faster search and minor fixes.",
  },
  dataDirectory,
});

/** Records what the page copies on `<html data-copied>`. */
const recordCopies = (page: Page) =>
  page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          document.documentElement.dataset.copied = text;
        },
      },
    });
  });

test("Docker installs show an update notice with a command to copy", async ({
  page,
}) => {
  await page.route("**/api/app-update/status", (route) =>
    route.fulfill({ json: updateStatus("docker", "/data") })
  );
  await recordCopies(page);

  await signIn(page);

  const toggle = page.getByRole("button", {
    name: "Open navigation",
    exact: true,
  });
  if (await toggle.isVisible()) await toggle.click();
  const sidebarNotice = page.getByRole("link", {
    name: /Update available · v4\.3\.0/,
  });
  await expect(sidebarNotice).toBeVisible();
  await sidebarNotice.click();

  await expect(
    page.getByRole("heading", { name: "App updates", exact: true })
  ).toBeVisible();
  const card = page.locator("#app-updates");
  await expect(card.getByText("docker compose down -v")).toBeVisible();
  await expect(
    card.getByText("docker compose pull && docker compose up -d")
  ).toBeVisible();
  await expect(
    card.getByText("git pull && docker compose up -d --build")
  ).toBeVisible();
  await card
    .getByRole("button", { name: "Copy prebuilt docker image command" })
    .click();
  await expect(page.locator("html")).toHaveAttribute(
    "data-copied",
    "docker compose pull && docker compose up -d"
  );
  expect(
    await page
      .locator("main")
      .evaluate((el) => el.scrollWidth <= el.clientWidth)
  ).toBeTruthy();
});

test("A Git checkout shows the command that moves it to the new release", async ({
  page,
}) => {
  await page.route("**/api/app-update/status", (route) =>
    route.fulfill({ json: updateStatus("git", "/srv/h-tosho/server/data") })
  );
  await recordCopies(page);
  await signIn(page);
  await page.goto("/settings?tab=account");

  const card = page.locator("#app-updates");
  await card.getByText("Release notes", { exact: true }).click();
  await expect(card.getByText("Faster search and minor fixes.")).toBeVisible();
  await expect(card.getByText("/srv/h-tosho/server/data")).toBeVisible();
  await card.getByRole("button", { name: "Copy git checkout command" }).click();
  await expect(page.locator("html")).toHaveAttribute(
    "data-copied",
    "git fetch --tags && git checkout v4.3.0 && npm ci && npm run build"
  );
  expect(
    await page
      .locator("main")
      .evaluate((el) => el.scrollWidth <= el.clientWidth)
  ).toBeTruthy();
});
