import { expect, test } from "@playwright/test";
import { seriesDetail } from "./fixtures";

function mockSeriesIdentify(
  page: import("@playwright/test").Page,
  seriesId: number
) {
  return Promise.all([
    page.route("**/__test__/cover.svg*", (route) =>
      route.fulfill({
        contentType: "image/svg+xml",
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="180"><rect width="120" height="180" fill="#395d65"/></svg>`,
      })
    ),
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
            id: seriesId,
            name: "Policy Test Series",
            bookCount: 1,
            pageCount: 100,
            cover: null,
            status: "matched",
            providerId: "anilist",
            providerSeriesId: "al-90",
            matchScore: 0.92,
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
    page.route(`**/api/series/${seriesId}`, (route) =>
      route.fulfill({
        json: seriesDetail({
          series: { id: seriesId, libraryId: 7, name: "Policy Test Series" },
          kavita: { summary: "Current summary", language: "en" },
          match: {
            kavitaSeriesId: seriesId,
            status: "matched",
            providerId: "anilist",
            providerSeriesId: "al-90",
            matchScore: 0.92,
            confirmed: true,
          },
        }),
      })
    ),
    page.route(`**/api/series/${seriesId}/applied-cover`, (route) =>
      route.fulfill({ json: { coverUrl: null, volumeCoverUrls: null } })
    ),
    page.route(`**/api/series/${seriesId}/candidates/anilist/al-90`, (route) =>
      route.fulfill({
        json: {
          providerId: "anilist",
          providerSeriesId: "al-90",
          title: "Policy Test Series",
          summary: "Proposed summary",
          genres: ["Action"],
          tags: ["Adventure"],
          artists: ["Artist"],
          writers: ["Writer"],
          coverUrl: "/__test__/cover.svg?id=al-90",
          volumeCovers: [],
          titleOptions: ["Policy Test Series"],
          titleChoices: {
            options: ["Policy Test Series"],
            defaultTitle: "Policy Test Series",
            editionLabel: null,
            notice: null,
            plainTitleChosen: false,
          },
        },
      })
    ),
  ]);
}

test("Field Policy toggles respond optimistically and chain server revisions without 409", async ({
  page,
}) => {
  await mockSeriesIdentify(page, 90);

  let serverRevision = 1;
  let serverLocked: string[] = [];
  const sentRevisions: number[] = [];
  let releaseFirstSave!: () => void;
  const firstSaveGate = new Promise<void>((resolve) => {
    releaseFirstSave = resolve;
  });

  await page.route("**/api/series/90/field-locks", async (route) => {
    if (route.request().method() === "POST") {
      return route.fulfill({
        json: {
          lockedFields: serverLocked,
          revision: serverRevision,
        },
      });
    }
    const body = route.request().postDataJSON() as {
      lockedFields: string[];
      expectedRevision: number;
    };
    sentRevisions.push(body.expectedRevision);
    if (sentRevisions.length === 1) await firstSaveGate;
    if (body.expectedRevision !== serverRevision) {
      return route.fulfill({
        status: 409,
        json: { error: "Field policy changed in another tab" },
      });
    }
    serverRevision++;
    serverLocked = body.lockedFields;
    return route.fulfill({
      json: {
        lockedFields: serverLocked,
        revision: serverRevision,
      },
    });
  });

  await page.goto("/libraries/7");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  await page
    .getByRole("button", {
      name: "Review metadata for Policy Test Series",
      exact: true,
    })
    .click();

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Proposed summary")).toBeVisible();
  await dialog.getByText("Protected from H-Tosho sync").click();

  const fieldset = dialog.getByRole("group", {
    name: "Never overwrite these fields",
  });
  const summaryBox = fieldset.getByLabel("Description", { exact: true });
  const genresBox = fieldset.getByLabel("Genres", { exact: true });
  const tagsBox = fieldset.getByLabel("Tags", { exact: true });

  // First click starts PUT #1 (held open); checkbox updates immediately and siblings stay enabled.
  await summaryBox.click();
  await expect(summaryBox).toBeChecked();
  await expect(genresBox).toBeEnabled();
  await expect(tagsBox).toBeEnabled();

  // Rapidly toggle two more fields while PUT #1 is still in flight.
  await genresBox.click();
  await tagsBox.click();
  await expect(genresBox).toBeChecked();
  await expect(tagsBox).toBeChecked();

  // Release PUT #1; queued saves chain revisions 1 -> 2 -> 3 cleanly.
  releaseFirstSave();
  await expect.poll(() => sentRevisions).toEqual([1, 2, 3]);
  expect(serverRevision).toBe(4);
  expect(serverLocked).toEqual(["summary", "genres", "tags"]);
  await expect(summaryBox).toBeChecked();
  await expect(genresBox).toBeChecked();
  await expect(tagsBox).toBeChecked();
});

test("Field Policy conflict rolls back optimistic state and shows an error toast", async ({
  page,
}) => {
  await mockSeriesIdentify(page, 91);

  await page.route("**/api/series/91/field-locks", async (route) => {
    if (route.request().method() === "POST") {
      return route.fulfill({
        json: {
          lockedFields: ["title"],
          revision: 2,
        },
      });
    }
    return route.fulfill({
      status: 409,
      json: { error: "Field policy changed in another tab" },
    });
  });

  await page.goto("/libraries/7");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  await page
    .getByRole("button", {
      name: "Review metadata for Policy Test Series",
      exact: true,
    })
    .click();

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Proposed summary")).toBeVisible();
  await dialog.getByText("Protected from H-Tosho sync (1)").click();

  const fieldset = dialog.getByRole("group", {
    name: "Never overwrite these fields",
  });
  const summaryBox = fieldset.getByLabel("Description", { exact: true });
  await summaryBox.click();

  // Conflict triggers danger toast and rolls back the optimistic checkbox.
  await expect(page.getByText("Could not save field protection")).toBeVisible();
  await expect(summaryBox).not.toBeChecked();
  await expect(fieldset.getByLabel("Title", { exact: true })).toBeChecked();
});
