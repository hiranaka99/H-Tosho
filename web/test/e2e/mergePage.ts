import type { Page } from "@playwright/test";

/** Page helpers shared by the merge browser tests. */

/** The merge folder, and no earlier files, matches or duplicates for any gallery. */
export async function mockMergeWorkspace(page: Page) {
  await page.route("**/api/settings/downloader", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      json: {
        ...(await response.json()),
        downloadDirectory: "/library/downloads",
        format: "cbz",
      },
    });
  });
  await page.route("**/api/downloads/gallery-files?**", (route) =>
    route.fulfill({ json: { files: [] } })
  );
  for (const check of ["library-matches", "duplicates"])
    await page.route(`**/api/downloads/${check}`, (route) =>
      route.fulfill({ json: { reports: [], warnings: [] } })
    );
}

/** The Tasks the page queues from now on, each accepted at once. */
export async function captureJobs(page: Page) {
  const jobs: Record<string, unknown>[] = [];
  await page.route("**/api/jobs", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    jobs.push(route.request().postDataJSON());
    return route.fulfill({ json: { id: 9100 + jobs.length } });
  });
  return jobs;
}

/** Ticks series on the shelf and returns the button that opens the merge dialog. */
export async function selectToMerge(page: Page, names: string[]) {
  await page.goto("/libraries/7");
  await page
    .getByRole("button", { name: "Select to merge", exact: true })
    .click();
  for (const name of names)
    await page
      .getByRole("button", { name: `Select ${name}`, exact: true })
      .click();
  return page
    .getByRole("region", { name: "Series selection", exact: true })
    .getByRole("button", { name: /^Merge/ });
}

export async function openMergeTargets(page: Page) {
  await page.goto("/downloader?tab=search&q=garden");
  await page
    .getByRole("button", { name: "Select galleries", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Select Garden Stories 02", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Add to existing series", exact: true })
    .filter({ visible: true })
    .click();
}
