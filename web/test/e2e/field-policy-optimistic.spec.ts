import { expect, test } from "@playwright/test";
import { seriesDetail, candidatePreview, matchedRow } from "./fixtures";
import { authenticate } from "./auth";
import { mockKavita } from "./libraryPage";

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
    mockKavita(page, [
      matchedRow({ id: seriesId, name: "Policy Test Series" }),
    ]),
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
        json: candidatePreview({
          providerSeriesId: "al-90",
          title: "Policy Test Series",
          genres: ["Action"],
          tags: ["Adventure"],
          artists: ["Artist"],
          writers: ["Writer"],
          coverUrl: "/__test__/cover.svg?id=al-90",
          volumeCovers: [],
        }),
      })
    ),
  ]);
}

test("a protected field locks its row at once and stays protected; a refused change is undone and explained", async ({
  page,
}) => {
  await mockSeriesIdentify(page, 90);
  let policy = { lockedFields: [] as string[], revision: 1 };
  let conflict = false;
  const save = Promise.withResolvers<void>();
  await page.route("**/api/series/90/field-locks", async (route) => {
    if (route.request().method() === "POST")
      return route.fulfill({ json: policy });
    const body = route.request().postDataJSON();
    expect(body.expectedRevision).toBe(policy.revision);
    if (conflict)
      return route.fulfill({
        status: 409,
        json: { error: "Field policy changed in another tab" },
      });
    await save.promise;
    policy = {
      lockedFields: body.lockedFields,
      revision: policy.revision + 1,
    };
    return route.fulfill({ json: policy });
  });
  await authenticate(page);
  await page.goto("/libraries/7");
  const review = page.getByRole("button", {
    name: "Review metadata for Policy Test Series",
    exact: true,
  });
  const dialog = page.getByRole("dialog");
  const fields = dialog.getByRole("group", {
    name: "Never overwrite these fields",
  });
  const description = fields.getByLabel("Description", { exact: true });
  const genres = fields.getByLabel("Genres", { exact: true });

  // The tick shows while its save is still held, and its neighbour stays usable.
  await review.click();
  await dialog.getByText("Protected from H-Tosho sync").click();
  await description.click();
  await expect(description).toBeChecked();
  await expect(genres).toBeEnabled();
  save.resolve();

  // The protected field leaves the decision list, but can be unlocked in place.
  const lockedRow = dialog.getByRole("group", {
    name: "Description",
    exact: true,
  });
  await expect(lockedRow.getByText(/^Protected/)).toBeVisible();
  await expect(lockedRow.getByRole("checkbox")).toHaveCount(0);
  await expect(
    lockedRow.getByRole("button", { name: "Unlock Description", exact: true })
  ).toBeVisible();
  await expect.poll(() => policy.lockedFields).toEqual(["summary"]);

  await page.keyboard.press("Escape");
  await review.click();
  await dialog.getByText("Protected from H-Tosho sync (1)").click();
  await expect(description).toBeChecked();

  conflict = true;
  await genres.click();
  await expect(page.getByText("Could not save field protection")).toBeVisible();
  await expect(genres).not.toBeChecked();
  await expect(description).toBeChecked();
});
