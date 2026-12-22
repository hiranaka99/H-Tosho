import { expect, test } from "@playwright/test";
import { seriesDetail } from "./fixtures";

async function signInToLibrary(page: import("@playwright/test").Page) {
  await page.goto("/libraries/7");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

test("Library tools saves a per-library title language override and Keep current title", async ({
  page,
}) => {
  await Promise.all([
    page.route("**/api/kavita/status", (route) =>
      route.fulfill({ json: { configured: true, version: "0.9.0" } })
    ),
    page.route("**/api/kavita/libraries", (route) =>
      route.fulfill({
        json: [
          { id: 7, name: "Manga" },
          { id: 8, name: "Japanese" },
        ],
      })
    ),
    page.route("**/api/kavita/libraries/*/series", (route) =>
      route.fulfill({ json: [] })
    ),
  ]);

  await signInToLibrary(page);

  const openTools = async () => {
    const button = page.getByRole("button", {
      name: "Library tools",
      exact: true,
    });
    await expect(button).toBeVisible();
    await button.click();
    return page.getByLabel("Title language", { exact: true });
  };

  let select = await openTools();
  await expect(select).toHaveValue("");
  await expect(select.locator("option")).toHaveText([
    "Use global setting",
    "English",
    "Romaji",
    "Native",
    "Provider's default",
    "Keep current title",
  ]);

  for (const value of ["native", "keep", ""]) {
    const saved = page.waitForResponse(
      (res) =>
        res.url().endsWith("/api/libraries/7/override") &&
        res.request().method() === "PUT" &&
        res.status() === 200
    );
    await select.selectOption(value);
    await saved;
    await page.reload();
    select = await openTools();
    await expect(select).toHaveValue(value);
  }
});

test("Identify leaves Title unchecked under Keep current title, and still lets the user check and pick any title", async ({
  page,
}) => {
  const applyPayloads: {
    selectedTitle?: string;
    excludedFields?: string[];
  }[] = [];

  await Promise.all([
    page.route("**/api/kavita/status", (route) =>
      route.fulfill({ json: { configured: true, version: "0.9.0" } })
    ),
    page.route("**/api/kavita/libraries", (route) =>
      route.fulfill({ json: [{ id: 7, name: "Manga" }] })
    ),
    page.route("**/api/kavita/libraries/7/series", (route) =>
      route.fulfill({
        json: [
          {
            id: 95,
            name: "Frieren at the Funeral",
            bookCount: 1,
            pageCount: 100,
            cover: null,
            status: "matched",
            providerId: "anilist",
            providerSeriesId: "al-95",
            matchScore: 0.98,
            confirmed: true,
            lastSyncedAt: null,
            dateAdded: null,
            errorMessage: null,
            artists: [],
            tags: [],
          },
        ],
      })
    ),
    page.route("**/api/series/95", (route) =>
      route.fulfill({
        json: seriesDetail({
          series: { id: 95, libraryId: 7, name: "Frieren at the Funeral" },
          kavita: { summary: "Old summary", language: "en" },
          match: {
            kavitaSeriesId: 95,
            status: "matched",
            providerId: "anilist",
            providerSeriesId: "al-95",
            matchScore: 0.98,
            confirmed: true,
          },
        }),
      })
    ),
    page.route("**/api/series/95/field-locks", (route) =>
      route.fulfill({ json: { lockedFields: [], revision: 1 } })
    ),
    page.route("**/api/series/95/applied-cover", (route) =>
      route.fulfill({ json: { coverUrl: null, volumeCoverUrls: null } })
    ),
    page.route("**/api/series/95/candidates/anilist/al-95", (route) =>
      route.fulfill({
        json: {
          providerId: "anilist",
          providerSeriesId: "al-95",
          title: "Sousou no Frieren",
          summary: "New summary",
          genres: ["Fantasy"],
          tags: [],
          artists: [],
          writers: [],
          titleOptions: [
            "Frieren: Beyond Journey's End",
            "Sousou no Frieren",
            "葬送のフリーレン",
          ],
          titleChoices: {
            options: [
              "Frieren: Beyond Journey's End",
              "Sousou no Frieren",
              "葬送のフリーレン",
            ],
            defaultTitle: "Frieren: Beyond Journey's End",
            editionLabel: null,
            notice: null,
            plainTitleChosen: false,
            keepCurrentTitle: true,
          },
        },
      })
    ),
    page.route("**/api/series/95/apply", (route) => {
      applyPayloads.push(route.request().postDataJSON());
      return route.fulfill({ json: { id: 501 } });
    }),
  ]);

  await signInToLibrary(page);

  const openReview = async () => {
    await page
      .getByRole("button", {
        name: "Review metadata for Frieren at the Funeral",
        exact: true,
      })
      .click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("New summary")).toBeVisible();
    return dialog;
  };

  // First apply: Title starts unchecked; applying excludes "title".
  let dialog = await openReview();
  const titleBox = dialog
    .getByRole("region", { name: "Field changes" })
    .getByRole("checkbox", { name: "Title", exact: true });
  const summaryBox = dialog
    .getByRole("region", { name: "Field changes" })
    .getByRole("checkbox", { name: "Description", exact: true });
  await expect(titleBox).not.toBeChecked();
  await expect(summaryBox).toBeChecked();
  await dialog.getByRole("button", { name: /^Apply / }).click();
  await expect(dialog).toBeHidden();
  expect(applyPayloads[0]?.excludedFields).toContain("title");

  // Second apply: user checks Title, picks Romaji, and applies without excluding "title".
  dialog = await openReview();
  const titleBox2 = dialog
    .getByRole("region", { name: "Field changes" })
    .getByRole("checkbox", { name: "Title", exact: true });
  await expect(titleBox2).not.toBeChecked();
  await titleBox2.check();
  await expect(titleBox2).toBeChecked();
  await dialog
    .getByLabel("Proposed series title", { exact: true })
    .selectOption("Sousou no Frieren");
  await dialog.getByRole("button", { name: /^Apply / }).click();
  await expect(dialog).toBeHidden();
  expect(applyPayloads[1]?.excludedFields).not.toContain("title");
  expect(applyPayloads[1]?.selectedTitle).toBe("Sousou no Frieren");
});
