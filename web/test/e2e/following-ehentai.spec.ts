import { expect, type Page } from "@playwright/test";
import { test } from "./webApp";
import type { WatchedSearch } from "../../../server/src/contracts/following";
import { authenticate } from "./auth";
import { removeAccount, saveAccount } from "./ehentaiAccount";

test.describe.configure({ mode: "serial" });

const WARNING =
  "E-Hentai limits how fast H-Tosho can send requests. Each check takes several seconds and shares that limit with downloads and searches, so many E-Hentai watches slow those down.";

test.afterEach(async ({ page }, testInfo) => {
  const cleanup = await page.request.delete(
    `/api/__test/ehentai-following/${testInfo.project.name}`
  );
  expect(cleanup.ok()).toBeTruthy();
  await removeAccount(page);
});

async function watches(page: Page): Promise<WatchedSearch[]> {
  const response = await page.request.get("/api/watched-searches");
  expect(response.ok()).toBeTruthy();
  return response.json();
}

test("with an account saved, E-Hentai searches can be watched, with the request-limit warning", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const project = testInfo.project.name;
  const query = `artist:e2e-ehentai-${project}`;
  await authenticate(page);
  await saveAccount(page);

  // Watch on an E-Hentai search is enabled, with the warning beside it.
  await page.goto(`/downloader?source=ehentai&q=${encodeURIComponent(query)}`);
  await expect(
    page.getByText(`E-Hentai fixture gallery ${project} 0`).first()
  ).toBeVisible();
  const watch = page.getByRole("button", { name: "Watch this search" });
  await expect(watch).toBeEnabled();
  await expect(page.getByText(WARNING, { exact: true })).toBeVisible();
  await watch.click();
  await expect(watch).toHaveAttribute("aria-pressed", "true");
  const created = (await watches(page)).find(
    (item) => item.source === "ehentai" && item.query.startsWith(query)
  );
  expect(created?.query).toBe(`${query} language:"english$"`);

  await page.goto("/downloader?tab=watched");

  // The add-watch form offers E-Hentai, and warns only while it is chosen.
  await page.getByRole("button", { name: /^Manage watches/ }).click();
  const form = page.getByRole("form", { name: "Add a watched search" });
  const source = form.getByRole("combobox", { name: "Watched search source" });
  await expect(source.locator("option")).toHaveText([
    "Hitomi.la",
    "nHentai",
    "E-Hentai",
  ]);
  await source.selectOption("ehentai");
  const sheet = page.getByRole("dialog", { name: "Manage watches" });
  await expect(sheet.getByText(WARNING, { exact: true })).toBeVisible();
  await source.selectOption("hitomi");
  await expect(sheet.getByText(WARNING, { exact: true })).toHaveCount(0);
  await source.selectOption("ehentai");
  await expect(sheet.getByText(WARNING, { exact: true })).toBeVisible();
  await form
    .getByRole("combobox", { name: "Watched search query" })
    .fill(`${query}-hand`);
  await form.getByRole("button", { name: "Add watch", exact: true }).click();
  await expect
    .poll(async () => (await watches(page)).map((item) => item.query))
    .toContain(`${query}-hand language:"english$"`);
});

test("without an account, Watch on an E-Hentai search says why it's unavailable and still shows the request-limit warning", async ({
  page,
}, testInfo) => {
  const query = `artist:e2e-ehentai-${testInfo.project.name}`;
  await authenticate(page);
  await page.goto(`/downloader?source=ehentai&q=${encodeURIComponent(query)}`);
  await expect(
    page
      .getByText(`E-Hentai fixture gallery ${testInfo.project.name} 0`)
      .first()
  ).toBeVisible();
  const watch = page.getByRole("button", { name: "Watch this search" });
  await expect(watch).toBeDisabled();
  const reason =
    "Save an E-Hentai account in Settings → Sources before watching E-Hentai.";
  await expect(page.getByText(reason, { exact: true })).toBeVisible();
  await expect(page.getByText(WARNING, { exact: true })).toBeVisible();
  await expect(watch).toHaveAccessibleDescription(`${reason} ${WARNING}`);
});

test("an E-Hentai watch saved before queries named their language shows its search as watched", async ({
  page,
}, testInfo) => {
  const project = testInfo.project.name;
  const query = `artist:e2e-ehentai-${project}`;
  await authenticate(page);
  await saveAccount(page);
  const older = await page.request.post(
    `/api/__test/ehentai-following/${project}/older-watch`
  );
  expect(older.ok()).toBeTruthy();
  await page.goto(`/downloader?source=ehentai&q=${encodeURIComponent(query)}`);
  await expect(
    page.getByText(`E-Hentai fixture gallery ${project} 0`).first()
  ).toBeVisible();
  const watch = page.getByRole("button", { name: "Watch this search" });
  await expect(watch).toHaveAttribute("aria-pressed", "true");
  expect(
    (await watches(page)).filter((item) => item.query.startsWith(query))
  ).toHaveLength(1);
});
